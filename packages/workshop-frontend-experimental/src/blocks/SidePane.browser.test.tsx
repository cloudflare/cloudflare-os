/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import '@/styles.css'
import { SidePane, type SidePaneProps } from './SidePane'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const ACTIVE = { key: 'slides', title: 'Slides' }

// Each placement's own props, which `Omit` over the union of them would lose.
type Without<Props, Key extends PropertyKey> = Props extends unknown ? Omit<Props, Key> : never

const mount = (props: Without<SidePaneProps, 'children' | 'active'>) => {
  host = document.createElement('div')
  host.className = 'flex h-96 w-[48rem] flex-col'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<SidePane {...props} active={ACTIVE}>The app</SidePane>)
  return host
}

/** What the header's first control is named, once it is drawn. */
const firstControl = (container: HTMLElement) => vi.waitFor(() => {
  const first = container.querySelector('header button')
  expect(first).not.toBeNull()
  return first!.getAttribute('aria-label')
})

// Within the pane: a header bubble leaves a copy of itself behind in the document as it goes.
const openMore = async (container: HTMLElement) => {
  await userEvent.click(page.elementLocator(container).getByRole('button', { name: 'More for Slides' }))
  await expect.element(page.getByRole('menu')).toBeVisible()
}

const lastControl = (container: HTMLElement) => [...container.querySelectorAll('header button')].at(-1)?.getAttribute('aria-label')

const openSizes = async (container: HTMLElement) => {
  await userEvent.click(page.elementLocator(container).getByRole('button', { name: 'Pane size' }))
  await vi.waitFor(() => expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull())
}

// The sizes the menu lists, the one it has ticked. It is drawn outside the pane, over its button.
const sizeItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
const sizes = () => sizeItems().map((item) => `${item.textContent}${item.getAttribute('aria-checked') === 'true' ? ' ✓' : ''}`)
const sizeItem = (name: string) => sizeItems().find((item) => item.textContent === name)!

describe('SidePane header', () => {
  it('has the way to the code in more, and back to the gadget once it is shown, never in the header', async () => {
    await page.viewport(1024, 640)
    const onViewCode = vi.fn<() => void>()
    const container = mount({ placement: 'beside', onHide: () => {}, onShrink: () => {}, besideChat: true, onViewCode })

    // With the chat in sight there is no Chat either: more is all the header starts with.
    expect(await firstControl(container)).toBe('More for Slides')
    await openMore(container)
    await userEvent.click(page.getByRole('menuitem', { name: 'Show the code' }))
    expect(onViewCode).toHaveBeenCalledTimes(1)
    root?.unmount()
    host?.remove()

    const showingCode = mount({ placement: 'beside', onHide: () => {}, onViewCode, viewingCode: true })
    await openMore(showingCode)
    await expect.element(page.getByRole('menuitem', { name: 'Show the gadget' })).toBeVisible()
  })

  it('starts with the way to have the page back where it took all of its room, named for the page it is', async () => {
    await page.viewport(1024, 640)
    const onShrink = vi.fn<() => void>()
    const overChat = mount({ placement: 'beside', onHide: () => {}, expanded: true, onShrink, onExpand: () => {}, besideChat: true })

    expect(await firstControl(overChat)).toBe('Show the chat')
    await userEvent.click(page.elementLocator(overChat).getByRole('button', { name: 'Show the chat' }))
    expect(onShrink).toHaveBeenCalledTimes(1)
    root?.unmount()
    host?.remove()

    const overWorkspace = mount({ placement: 'beside', onHide: () => {}, expanded: true, onShrink, onExpand: () => {} })
    expect(await firstControl(overWorkspace)).toBe('Show the workspace')
  })

  it('has nothing to have back while the page is beside it', async () => {
    await page.viewport(1024, 640)
    const container = mount({ placement: 'beside', onHide: () => {}, onShrink: () => {}, onExpand: () => {}, besideChat: true, onReload: () => {} })

    expect(await firstControl(container)).toBe('More for Slides')
  })

  it('ends with the way to show the library while it is put away, with how many it has', async () => {
    await page.viewport(1024, 640)
    const onShow = vi.fn<() => void>()
    const container = mount({ placement: 'beside', onHide: () => {}, library: { count: 3, onShow } })

    await vi.waitFor(() => expect(lastControl(container)).toBe('Show the library, 3 in it'))
    await userEvent.click(page.elementLocator(container).getByRole('button', { name: 'Show the library, 3 in it' }))
    expect(onShow).toHaveBeenCalledOnce()
  })

  it('names the library where it is the list that is shown, with only the way to put it away', async () => {
    await page.viewport(1024, 640)
    const onHide = vi.fn<() => void>()
    host = document.createElement('div')
    host.style.cssText = 'display: flex; height: 400px; width: 600px'
    document.body.appendChild(host)
    root = createRoot(host)
    root.render(<SidePane placement="beside" onHide={onHide} library={{ count: 3 }}><p>The list</p></SidePane>)

    await vi.waitFor(() => expect(host!.querySelector('h2')?.textContent).toBe('Library3'))
    expect(host.querySelector('section')!.getAttribute('aria-label')).toBe('Library')
    expect([...host.querySelectorAll('header button')].map((button) => button.getAttribute('aria-label'))).toEqual(['Hide pane'])
  })

  it('has its sizes in one menu at the end of the header, the one it has ticked, with the way to put it away', async () => {
    await page.viewport(1024, 640)
    const onExpand = vi.fn<() => void>()
    const onHide = vi.fn<() => void>()
    const container = mount({ placement: 'beside', onHide, onShrink: () => {}, onExpand, fullScreen: false, onFullScreenChange: () => {} })

    await vi.waitFor(() => expect(lastControl(container)).toBe('Pane size'))
    await openSizes(container)
    expect(sizes()).toEqual(['Side by side ✓', 'Expanded', 'Full screen'])
    await userEvent.click(sizeItem('Expanded'))
    expect(onExpand).toHaveBeenCalledTimes(1)

    await openSizes(container)
    await userEvent.click(page.getByRole('menuitem', { name: 'Hide' }))
    expect(onHide).toHaveBeenCalledTimes(1)
  })

  it('leaves full screen for the size chosen, back beside the page from all of its room', async () => {
    await page.viewport(1024, 640)
    const onShrink = vi.fn<() => void>()
    const onFullScreenChange = vi.fn<(on: boolean) => void>()
    const container = mount({ placement: 'beside', onHide: () => {}, expanded: true, onShrink, onExpand: () => {}, fullScreen: true, onFullScreenChange })

    // Gone into full screen, the header goes away by itself, and is had back by its bar.
    await vi.waitFor(() => expect(container.querySelector('header')!.parentElement!.inert).toBe(true), { timeout: 3000 })
    await userEvent.click(page.elementLocator(container).getByRole('button', { name: 'Show the header' }))
    await openSizes(container)
    expect(sizes()).toEqual(['Side by side', 'Expanded', 'Full screen ✓'])
    await userEvent.click(sizeItem('Side by side'))
    expect(onFullScreenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(onShrink).toHaveBeenCalledTimes(1)
  })

  it('has a button for full screen as the page, and one to put it away with nothing shown', async () => {
    await page.viewport(1024, 640)
    const asPage = mount({ placement: 'page', fullScreen: false, onFullScreenChange: () => {} })
    await vi.waitFor(() => expect(lastControl(asPage)).toBe('Full screen'))
    root?.unmount()
    host?.remove()

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    root.render(<SidePane placement="beside" onHide={() => {}}>Nothing</SidePane>)
    const empty = host
    await vi.waitFor(() => expect(lastControl(empty)).toBe('Hide pane'))
  })

  it('ends with Chat as the page', async () => {
    await page.viewport(1024, 640)
    const container = mount({ placement: 'page', chat: { chats: [], onOpenChat: () => {}, onNewChat: () => {} } })

    await vi.waitFor(() => expect(container.querySelector('header button:last-of-type')).not.toBeNull())
    const buttons = [...container.querySelectorAll('header button')]
    expect(buttons.at(-1)!.getAttribute('aria-label')).toBe('New chat with Slides beside it')
  })
})
