/* eslint-disable react/react-in-jsx-scope */
// A gatekeeper's configurator in Chromium, in place in a scrolled dialog body as `SetUpConnection`
// shows it: a frame built as a gatekeeper's build builds one, with no origin, over the real host
// protocol. Its form is driven through the frame; what is checked is the Workshop's side.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { RpcStub, RpcTarget } from 'capnweb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { commands, page, userEvent } from 'vitest/browser'
import { ResourceConfiguratorFrame } from './ResourceConfiguratorFrame'
import '@/styles.css'

type Edges = { top: number; bottom: number }

declare module 'vitest/browser' {
  interface BrowserCommands {
    /** The configurator frame's HTML for a module's source (`vitest.browser.config.ts`). */
    configuratorFrame: (source: string) => Promise<string>
    /** Scrolls the menu open in the configurator's frame to its first or last option, or the end of its status, and says where it, that (as `option`) and its field (focused) then are, in the frame. */
    scrollConfiguratorMenu: (to: 'first' | 'last' | 'status') => Promise<{
      top: number
      bottom: number
      option: Edges
      field: Edges
      focused: boolean
      highlighted: string | null
      scrolled: number
      frameHeight: number
    }>
  }
}

const PEOPLE_PICKER = `
import { Field, MultiAutocomplete, Section, h } from "@gadgets/configurator-ui";
export default {
  initial: { people: null },
  isReady: ({ values }) => Boolean(values.people),
  resourceUrl: ({ values }) => "https://chat.example.com/people/" + values.people,
  render: ({ values, setValues, ui }) => (
    <Section>
      <Field label="People">
        <MultiAutocomplete name="people" value={values.people} placeholder="Search people..."
          loadOptions={query => ui.searchPeople(query)} resolveOptions={ids => ui.resolvePeople(ids)}
          onChange={people => setValues({ people })} />
      </Field>
    </Section>
  ),
};
`

const SINGLE_PEOPLE_PICKER = `
import { Autocomplete, Field, Section, h } from "@gadgets/configurator-ui";
export default {
  initial: { person: null },
  isReady: ({ values }) => Boolean(values.person),
  resourceUrl: ({ values }) => "https://chat.example.com/people/" + values.person,
  render: ({ values, setValues, ui }) => (
    <Section>
      <Field label="People">
        <Autocomplete name="person" value={values.person} placeholder="Search people..."
          loadOptions={query => ui.searchPeople(query)}
          onChange={person => setValues({ person })} />
      </Field>
    </Section>
  ),
};
`

// The same with 240px of form over its field.
const LOWER_PEOPLE_PICKER = PEOPLE_PICKER.replace('<Section>', '<Section><div style={{ height: 240 }}>Everyone here can use what they share.</div>')

// And with it under the field instead.
const LONG_PEOPLE_PICKER = PEOPLE_PICKER.replace('</Section>', '<div style={{ height: 240 }}>Everyone here can use what they share.</div></Section>')

const PEOPLE = ['Ada Lovelace', 'Alan Turing', 'Grace Hopper', 'Katherine Johnson', 'Margaret Hamilton'].map((title) => ({
  value: title.split(' ')[0]!.toLowerCase(),
  title,
}))

class People extends RpcTarget {
  readonly resolved: string[][] = []
  readonly searched: string[] = []

  constructor(private readonly searchError?: string) {
    super()
  }

  searchPeople(query: string) {
    this.searched.push(query)
    if (this.searchError) throw new Error(this.searchError)
    return PEOPLE.filter((person) => person.title.toLowerCase().includes(query.toLowerCase()))
  }

  resolvePeople(ids: string[]) {
    this.resolved.push(ids)
    return PEOPLE.filter((person) => ids.includes(person.value))
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  await page.viewport(414, 896)
})

it('lays out a multi-select form, draws its popup past the dialog body, and collects what is picked', { timeout: 30_000 }, async () => {
  const iframeHtml = await commands.configuratorFrame(PEOPLE_PICKER)
  const people = new People()
  const onReady = vi.fn<(ready: boolean) => void>()
  let collect: (() => Promise<string>) | undefined
  await act(async () =>
    root.render(
      // As `SetUpConnectionDialog`'s body: scrolled, and padded at its sides.
      <div data-testid="body" style={{ width: 480, height: 240, padding: '0 24px', overflowY: 'auto' }}>
        <p style={{ height: 40, margin: 0 }}>Connect people</p>
        <ResourceConfiguratorFrame
          frame={{ iframeHtml, ui: new RpcStub(people) }}
          opening={<p>Opening...</p>}
          onCollect={(next) => (collect = next)}
          initialResource={{ resourceUrl: 'https://chat.example.com/people/ada,grace', resourceUrlPattern: 'https://chat.example.com/people/:people' }}
          acceptedResourceUrlPatterns={['https://chat.example.com/people/*']}
          onReady={onReady}
        />
        <div style={{ height: 600 }} />
      </div>,
    ),
  )
  const body = page.getByTestId('body').element()
  const iframe = body.querySelector('iframe')!
  const room = iframe.parentElement!
  const frame = page.frameLocator(page.elementLocator(iframe))
  const input = frame.getByRole('combobox', { name: 'People' })

  // Drawn, with the pre-filled people looked up in one batch, and the room as tall as the form.
  await expect.poll(() => people.resolved).toEqual([['ada', 'grace']])
  await expect.poll(() => iframe.style.opacity).toBe('1')
  const resting = room.offsetHeight
  expect(iframe.offsetHeight - resting).toBeLessThan(8)

  await input.click()
  // Its popup draws past the dialog body's end, uncut.
  await expect.poll(() => iframe.offsetHeight - room.offsetHeight).toBeGreaterThan(100)
  await expect.poll(() => iframe.getBoundingClientRect().bottom > body.getBoundingClientRect().bottom).toBe(true)
  // Placed each frame, so a frame after the height it is given.
  await expect.poll(() => iframe.style.clipPath).toMatch(/^inset\(0px( 0px){0,3}\)$/)
  await frame.getByRole('option', { name: 'Alan Turing' }).click()
  await frame.getByRole('option', { name: 'Katherine Johnson' }).click()
  await userEvent.keyboard('{Escape}')

  // The chips wrapped to a second line, which the room grows to.
  await expect.poll(() => room.offsetHeight).toBeGreaterThan(resting)
  await expect.poll(() => iframe.offsetHeight - room.offsetHeight).toBeLessThan(8)
  await frame.getByRole('button', { name: 'Remove Grace Hopper' }).click()

  await expect.poll(() => collect?.()).toBe('https://chat.example.com/people/ada,alan,katherine')
  expect(onReady).toHaveBeenLastCalledWith(true)
  expect(people.resolved).toHaveLength(1)
})

// In a window `windowHeight` tall, the configurator `above` px down a dialog body that is `height` tall
// under a `header`, its searches failing with any `searchError`.
const mountInDialog = async (
  source: string,
  {
    windowHeight = 800,
    header = 0,
    height,
    above,
    searchError,
  }: { windowHeight?: number; header?: number; height: number; above: number; searchError?: string },
) => {
  await page.viewport(414, windowHeight)
  const iframeHtml = await commands.configuratorFrame(source)
  const people = new People(searchError)
  let collect: (() => Promise<string>) | undefined
  await act(async () =>
    root.render(
      <>
        <p style={{ height: header, margin: 0 }}>Connect people</p>
        <div data-testid="body" style={{ height, overflowY: 'auto' }}>
          <button type="button" style={{ display: 'block', height: above }}>
            Cancel
          </button>
          <ResourceConfiguratorFrame
            frame={{ iframeHtml, ui: new RpcStub(people) }}
            opening={<p>Opening...</p>}
            onCollect={(next) => (collect = next)}
            initialResource={undefined}
            acceptedResourceUrlPatterns={['https://chat.example.com/people/*']}
            onReady={() => {}}
          />
          <div style={{ height: 600 }} />
        </div>
      </>,
    ),
  )
  const body = page.getByTestId('body').element()
  const iframe = body.querySelector('iframe')!
  await expect.poll(() => iframe.style.opacity).toBe('1')
  // The open menu, scrolled to an option or its status, and its field, in the window; and whether the
  // frame, which the host makes as tall as the menu only once told, has grown past it.
  const menuAt = async (to: 'first' | 'last' | 'status') => {
    const { top, bottom, option, field, frameHeight, ...rest } = await commands.scrollConfiguratorMenu(to)
    const frameTop = iframe.getBoundingClientRect().top
    const inWindow = (edges: Edges) => ({ top: frameTop + edges.top, bottom: frameTop + edges.bottom })
    const menu = inWindow({ top, bottom })
    return { menu, option: inWindow(option), field: inWindow(field), inFrame: bottom <= frameHeight, ...rest }
  }
  return { body, iframe, people, menuAt, frame: page.frameLocator(page.elementLocator(iframe)), collect: () => collect?.() }
}

// The window gets shorter as Android's on-screen keyboard makes it, opening for the picker's search
// (`interactive-widget`).
it('keeps the picker open and typed into as the window gets shorter, and closes it once focus leaves', { timeout: 30_000 }, async () => {
  const { iframe, people, frame } = await mountInDialog(PEOPLE_PICKER, { height: 380, above: 260 })
  const room = iframe.parentElement!
  const popupOpen = () => iframe.offsetHeight - room.offsetHeight > 8

  await frame.getByRole('combobox', { name: 'People' }).click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(() => iframe.getBoundingClientRect().bottom).toBeGreaterThan(490)

  await page.viewport(414, 490)
  await expect.poll(() => iframe.getBoundingClientRect().bottom).toBeLessThanOrEqual(490)
  expect(popupOpen()).toBe(true)
  await userEvent.keyboard('kath')
  await expect.poll(() => people.searched).toEqual(['', 'kath'])
  await userEvent.keyboard('{Backspace}{Backspace}{Backspace}{Backspace}')
  await expect.poll(() => people.searched).toEqual(['', 'kath', ''])
  await expect.poll(() => iframe.getBoundingClientRect().bottom).toBeGreaterThan(460)
  // The keyboard put away again, the popup and its frame take the room back.
  await page.viewport(414, 800)
  await expect.poll(() => iframe.getBoundingClientRect().bottom).toBeGreaterThan(490)

  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(popupOpen).toBe(false)
})

// Whether the menu is over its field or under it, and shows the option it is scrolled to whole.
const placed = ({ menu, option, field }: { menu: Edges; option: Edges; field: Edges }) => ({
  over: menu.bottom <= field.top,
  under: menu.top >= field.bottom,
  whole: option.top >= menu.top && option.bottom <= menu.bottom,
})
const OVER = { over: true, under: false, whole: true }
const UNDER = { over: false, under: true, whole: true }

it.each([
  ['as the window gets so short', 800],
  ['in a window already so short', 390],
])('keeps the last option within reach %s that little room is left under the field', { timeout: 30_000 }, async (_, windowHeight) => {
  const { people, menuAt, frame, collect } = await mountInDialog(PEOPLE_PICKER, { windowHeight, height: 380, above: 260 })
  await frame.getByRole('combobox', { name: 'People' }).click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(async () => placed(await menuAt('last'))).toEqual(UNDER)

  await page.viewport(414, 390)
  await expect.poll(async () => (await menuAt('last')).menu.bottom).toBeLessThanOrEqual(390)
  expect(placed(await menuAt('last'))).toEqual(UNDER)

  // Still typed into: every name has an "a".
  await userEvent.keyboard('a')
  await expect.poll(() => people.searched).toEqual(['', 'a'])
  await frame.getByRole('option', { name: 'Margaret Hamilton' }).click()
  await expect.poll(collect).toBe('https://chat.example.com/people/margaret')
})

it('keeps the last option within the dialog body while the form goes on past its end', { timeout: 30_000 }, async () => {
  const { body, people, menuAt, frame, collect } = await mountInDialog(LONG_PEOPLE_PICKER, { height: 200, above: 40 })
  await frame.getByRole('combobox', { name: 'People' }).click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(async () => placed(await menuAt('last'))).toEqual(UNDER)
  // The window goes on far below, but the frame is cut off with the body.
  expect((await menuAt('last')).menu.bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom)
  await frame.getByRole('option', { name: 'Margaret Hamilton' }).click()
  await expect.poll(collect).toBe('https://chat.example.com/people/margaret')
})

it('opens a menu over its field where a scrolled dialog body leaves more room, within what shows of the form', { timeout: 30_000 }, async () => {
  const { body, iframe, people, menuAt, frame, collect } = await mountInDialog(LOWER_PEOPLE_PICKER, { header: 160, height: 200, above: 40 })
  // Past the form's end, with room for a row of chips, or its menu would be kept to the body.
  body.scrollTop = 205
  const shownFrom = body.getBoundingClientRect().top
  // The form's top is under the header, where it is cut off.
  await expect.poll(() => iframe.getBoundingClientRect().top).toBeLessThan(shownFrom - 50)
  await frame.getByRole('combobox', { name: 'People' }).click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(async () => placed(await menuAt('first'))).toEqual(UNDER)

  await page.viewport(414, 390)
  await expect.poll(async () => placed(await menuAt('first'))).toEqual(OVER)
  for (const [to, name] of [['first', 'Ada Lovelace'], ['last', 'Margaret Hamilton']] as const) {
    const at = await menuAt(to)
    expect(placed(at)).toEqual(OVER)
    expect(at.menu.top).toBeGreaterThanOrEqual(shownFrom)
    await frame.getByRole('option', { name }).click()
  }

  // The keyboard put away again, it opens under its field as before.
  await page.viewport(414, 800)
  await expect.poll(async () => placed(await menuAt('first'))).toEqual(UNDER)
  await expect.poll(collect).toBe('https://chat.example.com/people/ada,margaret')
})

it.each([
  ['single', SINGLE_PEOPLE_PICKER],
  ['multi', PEOPLE_PICKER],
])('suppresses Enter on a %s picker while neither side can fit a row, then lets Enter pick once room returns', { timeout: 30_000 }, async (_, source) => {
  const { people, menuAt, frame, collect } = await mountInDialog(source, { height: 380, above: 260 })
  const input = frame.getByRole('combobox', { name: 'People' })
  await input.click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(async () => placed(await menuAt('first'))).toEqual(UNDER)

  // Highlight Ada before the keyboard shrinks the list below one row.
  await userEvent.keyboard('{ArrowDown}')
  await expect.poll(async () => (await menuAt('first')).highlighted).toBe('Ada Lovelace')

  await page.viewport(414, 333)
  await expect.poll(async () => placed(await menuAt('first')).whole).toBe(false)

  await userEvent.keyboard('{Enter}')
  await expect.poll(async () => {
    const at = await menuAt('first')
    return { focused: at.focused, highlighted: at.highlighted }
  }).toEqual({ focused: true, highlighted: 'Ada Lovelace' })
  await expect(collect()).rejects.toThrow(/not ready/i)

  // Once room returns, the preserved highlight is selectable by Enter again.
  await page.viewport(414, 800)
  await expect.poll(async () => {
    const at = await menuAt('first')
    return { ...placed(at), inFrame: at.inFrame }
  }).toEqual({ ...UNDER, inFrame: true })
  await userEvent.keyboard('{Enter}')
  await expect.poll(collect).toBe('https://chat.example.com/people/ada')
})

// A picker open in a window too short for its whole menu, which so grows as the dialog is scrolled
// down: its height says that the frame has been told where it is, as its place in the window does not.
const openUnderHeader = async () => {
  const dialog = await mountInDialog(PEOPLE_PICKER, { windowHeight: 400, header: 160, height: 240, above: 40 })
  const { body, people, menuAt, frame } = dialog
  await frame.getByRole('combobox', { name: 'People' }).click()
  await expect.poll(() => people.searched).toEqual([''])
  await expect.poll(async () => placed(await menuAt('first'))).toEqual(UNDER)
  // Off the frame, so that no option scrolled under the pointer is highlighted by it.
  await page.getByText('Connect people').hover()

  const menuHeight = async () => {
    const { menu } = await menuAt('first')
    return menu.bottom - menu.top
  }
  const resting = await menuHeight()
  const shownFrom = body.getBoundingClientRect().top
  // Scrolls the first option's top to `past` px under the header, which cuts it off there.
  const scrollUnder = async (past: number) => {
    body.scrollTop = (await menuAt('first')).option.top - shownFrom + past
    await expect.poll(menuHeight).toBeGreaterThan(resting + 20)
    expect((await menuAt('first')).option.top).toBeCloseTo(shownFrom - past, 0)
  }
  const scrollBack = async () => {
    body.scrollTop = 0
    await expect.poll(menuHeight).toBeCloseTo(resting, 0)
  }
  return { ...dialog, shownFrom, scrollUnder, scrollBack }
}

it('lets Enter pick an option with only its padding under the header', { timeout: 30_000 }, async () => {
  const { menuAt, collect, scrollUnder } = await openUnderHeader()
  await scrollUnder(3)
  await userEvent.keyboard('{ArrowDown}')
  await expect.poll(async () => (await menuAt('first')).highlighted).toBe('Ada Lovelace')
  await userEvent.keyboard('{Enter}')
  await expect.poll(collect).toBe('https://chat.example.com/people/ada')
})

it('suppresses Enter on an option scrolled under the header, then lets Enter pick it once scrolled back', { timeout: 30_000 }, async () => {
  const { menuAt, collect, shownFrom, scrollUnder, scrollBack } = await openUnderHeader()
  // The whole option, with the rest still in sight.
  await scrollUnder(45)
  expect((await menuAt('first')).menu.bottom).toBeGreaterThan(shownFrom + 100)

  await userEvent.keyboard('{ArrowDown}')
  await expect.poll(async () => (await menuAt('first')).highlighted).toBe('Ada Lovelace')
  expect((await menuAt('first')).option.bottom).toBeLessThan(shownFrom)
  await userEvent.keyboard('{Enter}')
  await expect(collect()).rejects.toThrow(/not ready/i)
  const at = await menuAt('first')
  expect({ focused: at.focused, highlighted: at.highlighted }).toEqual({ focused: true, highlighted: 'Ada Lovelace' })

  await scrollBack()
  expect((await menuAt('first')).highlighted).toBe('Ada Lovelace')
  await userEvent.keyboard('{Enter}')
  await expect.poll(collect).toBe('https://chat.example.com/people/ada')
})

it('keeps a long search error over its field off it, scrolled within the menu', { timeout: 30_000 }, async () => {
  const searchError = 'The directory could not be searched. '.repeat(6).trim()
  const { people, menuAt, frame } = await mountInDialog(PEOPLE_PICKER, { height: 380, above: 260, searchError })
  const input = frame.getByRole('combobox', { name: 'People' })
  await input.click()
  await expect.poll(() => people.searched).toEqual([''])
  // Several lines of it, rather than the one that says it is loading.
  await expect.poll(async () => {
    const { option } = await menuAt('status')
    return option.bottom - option.top
  }).toBeGreaterThan(60)
  expect(placed(await menuAt('status'))).toEqual(UNDER)

  // Little room over the field, but less under it.
  await page.viewport(414, 350)
  await expect.poll(async () => placed(await menuAt('status'))).toEqual(OVER)
  const at = await menuAt('status')
  expect(at.option.bottom).toBeLessThanOrEqual(at.field.top)
  expect(at.scrolled).toBeGreaterThan(0)

  // Fails if anything else, such as the error, would take the click.
  await input.click({ timeout: 2_000 })
  expect((await menuAt('status')).focused).toBe(true)
})
