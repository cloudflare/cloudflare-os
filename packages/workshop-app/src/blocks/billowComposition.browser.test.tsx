// The draft's editor while an IME composes, in Chromium: an edit made from outside it then (a pill
// put in, a link settled into one) waits for the composition to end and is made on what it
// committed, which only a real composition shows. CDP's `Input.imeSetComposition` composes as an
// IME does, and `Input.insertText` commits what it composed.

import { BillowEditor, defineItemRegistry, documentLength, type BillowDocument } from '@gadgets/billow'
import '@gadgets/billow/styles.css'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cdp } from 'vitest/browser'

const registry = defineItemRegistry()({
  pill: {
    render: (data: { label: string }) => data.label,
    toPlainText: (data: { label: string }) => data.label,
  },
})
type Registry = typeof registry
const pill = (id: string, label: string) => ({ type: 'item', id, itemType: 'pill', data: { label } }) as const

let element: HTMLDivElement
let editor: BillowEditor<Registry>

// With the focus, and the cursor at the end of `value`.
const open = (value: BillowDocument<Registry>) => {
  editor = new BillowEditor(element, { registry, value })
  element.focus()
  editor.setSelection({ anchor: documentLength(value), focus: documentLength(value) })
}

// What the field shows, its pills as their labels.
const shown = () => element.textContent?.replaceAll('\u200b', '')

// Importing Playwright's CDP augmentation would add Node globals to the browser TS project.
const sendCdp = async (method: string, params: object) => {
  const session = cdp()
  if (!('send' in session) || typeof session.send !== 'function') throw new Error('Composing needs Chromium CDP.')
  await session.send(method, params)
}
const compose = (text: string) => sendCdp('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
const commit = (text: string) => sendCdp('Input.insertText', { text })

beforeEach(() => {
  element = document.body.appendChild(document.createElement('div'))
  // As the composer draws its draft: without it, the browser collapses a trailing space as it composes.
  element.style.whiteSpace = 'pre-wrap'
})

afterEach(() => {
  editor.destroy()
  element.remove()
})

it('keeps what was composed when the document is replaced meanwhile, and makes the replacement on it', async () => {
  open(['Hello me '])
  await compose('にほん')
  expect(element.hasAttribute('data-billow-composing')).toBe(true)
  // Made as the composer makes a change: from the draft and the cursor it reports, which leave the
  // uncommitted text out, a pill put at the start and the cursor moved past it.
  expect(editor.getDocument()).toEqual(['Hello me '])
  const was = editor.getSelection()
  expect(was).toEqual({ anchor: 9, focus: 9 })
  expect(editor.replaceDocument([pill('a', 'Plan'), 'Hello me '], { history: 'record', selection: { anchor: 10, focus: 10 } })).toBe(true)
  // Waiting: the IME's text is still there, the replacement reported but not drawn.
  expect(shown()).toBe('Hello me にほん')
  expect(editor.getDocument()).toEqual([pill('a', 'Plan'), 'Hello me '])
  expect(editor.getSelection()).toEqual({ anchor: 10, focus: 10 })

  await commit('日本')
  expect(element.hasAttribute('data-billow-composing')).toBe(false)
  expect(editor.getDocument()).toEqual([pill('a', 'Plan'), 'Hello me 日本'])
  expect(shown()).toBe('PlanHello me 日本')
  // The cursor is after what was composed, where whoever was writing carries on.
  expect(editor.getSelection()).toEqual({ anchor: 12, focus: 12 })
  // Each is its own step to undo: the pill, then what was composed.
  expect(editor.undo()).toBe(true)
  expect(editor.getDocument()).toEqual(['Hello me 日本'])
  expect(editor.undo()).toBe(true)
  expect(editor.getDocument()).toEqual(['Hello me '])
})

it('settles words into a pill meanwhile against the draft without the uncommitted text', async () => {
  open(['see https://x '])
  await compose('かな')
  // The link's words become a pill, the cursor kept where it was: both are the draft's, so
  // neither is outside it.
  const was = editor.getSelection()!
  expect(was).toEqual({ anchor: 14, focus: 14 })
  expect(editor.replaceRange({ anchor: 4, focus: 13 }, [pill('l', 'x')], { anchor: was.focus - 8, focus: was.focus - 8 })).toBe(true)
  expect(editor.getDocument()).toEqual(['see ', pill('l', 'x'), ' '])
  expect(editor.updateItem('l', { label: 'Link' })).toBe(true)
  expect(shown()).toBe('see https://x かな')

  await commit('仮名')
  expect(editor.getDocument()).toEqual(['see ', pill('l', 'Link'), ' 仮名'])
  expect(shown()).toBe('see Link 仮名')
  expect(editor.getSelection()).toEqual({ anchor: 8, focus: 8 })
})

it('makes an edit asked for during a composition that is cancelled on the draft as it was', async () => {
  open(['Hello me '])
  await compose('にほん')
  expect(editor.replaceDocument([pill('a', 'Plan'), 'Hello me '], { history: 'reset', selection: 'end' })).toBe(true)
  // An IME cancels by composing nothing.
  await compose('')
  expect(editor.getDocument()).toEqual([pill('a', 'Plan'), 'Hello me '])
  expect(shown()).toBe('PlanHello me ')
  expect(editor.getSelection()).toEqual({ anchor: 10, focus: 10 })
})

it('replaces what was selected when edits on either side of it are made meanwhile', async () => {
  open(['Hello world!'])
  editor.setSelection({ anchor: 6, focus: 11 })
  await compose('にほん')
  // Two edits, each leaving `world` alone: a pill put at the start, then a note at the end.
  expect(editor.replaceRange({ anchor: 0, focus: 0 }, [pill('a', 'Plan')], { anchor: 1, focus: 1 })).toBe(true)
  expect(editor.replaceRange({ anchor: 13, focus: 13 }, [' note'], { anchor: 18, focus: 18 })).toBe(true)
  expect(editor.getDocument()).toEqual([pill('a', 'Plan'), 'Hello world! note'])

  await commit('日本')
  expect(editor.getDocument()).toEqual([pill('a', 'Plan'), 'Hello 日本! note'])
  expect(shown()).toBe('PlanHello 日本! note')
})
