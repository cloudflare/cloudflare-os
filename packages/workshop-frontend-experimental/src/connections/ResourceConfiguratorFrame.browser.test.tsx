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

declare module 'vitest/browser' {
  interface BrowserCommands {
    /** The configurator frame's HTML for a module's source (`vitest.browser.config.ts`). */
    configuratorFrame: (source: string) => Promise<string>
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

const PEOPLE = ['Ada Lovelace', 'Alan Turing', 'Grace Hopper', 'Katherine Johnson', 'Margaret Hamilton'].map((title) => ({
  value: title.split(' ')[0]!.toLowerCase(),
  title,
}))

class People extends RpcTarget {
  readonly resolved: string[][] = []

  searchPeople(query: string) {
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
