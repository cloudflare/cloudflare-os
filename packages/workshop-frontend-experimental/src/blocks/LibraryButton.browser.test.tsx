/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { LibraryButton, type LibraryButtonProps } from './LibraryButton'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const mount = (props: Partial<LibraryButtonProps>) => {
  host = document.createElement('div')
  host.className = 'flex justify-end p-16'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<LibraryButton count={0} onShow={() => {}} {...props} />)
  return host
}

const button = (container: HTMLElement) => vi.waitFor(() => {
  const found = container.querySelector('button')
  expect(found).not.toBeNull()
  return found!
})

describe('LibraryButton', () => {
  it('shows the list, saying how many are in it', async () => {
    const onShow = vi.fn<() => void>()
    const found = await button(mount({ count: 3, onShow }))
    expect(found.getAttribute('aria-label')).toBe('Show the library, 3 in it')
    await userEvent.click(found)
    expect(onShow).toHaveBeenCalledOnce()
  })
})

const list = (close: () => void) => (
  <>
    <input aria-label="Search" />
    <button type="button" onClick={close}>Inbox triage</button>
  </>
)

describe('LibraryButton, with its list over what is shown', () => {
  const popup = () => document.querySelector<HTMLElement>('[role=dialog]')
  const shown = () => vi.waitFor(() => {
    expect(popup()?.hasAttribute('data-open')).toBe(true)
    return popup()!
  })
  const gone = () => vi.waitFor(() => expect(popup()?.hasAttribute('data-open') ?? false).toBe(false))

  it('opens it, pressed meanwhile, and closes it on a pick', async () => {
    const found = await button(mount({ count: 3, onShow: undefined, list }))
    expect(found.getAttribute('aria-label')).toBe('Library, 3 in it')
    await userEvent.click(found)
    const card = await shown()
    expect(found.getAttribute('aria-expanded')).toBe('true')
    await userEvent.click(card.querySelector('button')!)
    await gone()
  })

  it('closes on Escape, back to its button, and on a click away, and opens again as it was left', async () => {
    const found = await button(mount({ count: 3, onShow: undefined, list }))
    await userEvent.click(found)
    const search = (await shown()).querySelector('input')!
    await userEvent.type(search, 'Reply')
    await userEvent.keyboard('{Escape}')
    await gone()
    await vi.waitFor(() => expect(document.activeElement).toBe(found))
    await userEvent.click(found)
    await shown()
    await userEvent.click(document.body, { position: { x: 4, y: 4 } })
    await gone()
    await userEvent.click(found)
    expect((await shown()).querySelector('input')!.value).toBe('Reply')
  })
})

describe('LibraryButton, with nothing in the library', () => {
  it('is disabled, and says why when clicked, showing nothing', async () => {
    const onShow = vi.fn<() => void>()
    const found = await button(mount({ onShow }))
    expect(found.getAttribute('aria-disabled')).toBe('true')

    // Forced: Playwright waits for an `aria-disabled` button to be enabled.
    await userEvent.click(found, { force: true })
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Nothing in the library yet'))
    expect(onShow).not.toHaveBeenCalled()
  })

  it('works as usual while the library is still being read', async () => {
    const found = await button(mount({ reading: true }))
    expect(found.getAttribute('aria-disabled')).toBeNull()
  })
})
