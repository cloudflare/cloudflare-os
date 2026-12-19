/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import '@/styles.css'
import { SplitLayout } from './SplitLayout'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

describe('SplitLayout, with something beside the page', () => {
  const frame = () => {
    host = document.createElement('div')
    host.style.cssText = 'position: fixed; inset: 0; display: flex'
    document.body.appendChild(host)
    root = createRoot(host)
    return host
  }
  const shown = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-beside]')!

  it('arrives with it shown, as on a reload, laid out to its card', async () => {
    await page.viewport(1200, 600)
    const container = frame()
    root!.render(<SplitLayout aside={<div data-beside>Beside</div>}>The page</SplitLayout>)
    await vi.waitFor(() => expect(container.querySelector('[data-beside]')).not.toBeNull())
    expect(shown(container).parentElement!.style.width).not.toMatch(/px/)
  })

  it.each([
    ['its share', 1200, undefined],
    ['a share it was left at in a wider window, kept to its limits in this one', 1000, 0.8],
  ])('lays it out at the width it will have while it opens, and lets it follow its card once open: %s', async (_, viewport, initialAsideShare) => {
    await page.viewport(viewport, 600)
    const container = frame()
    root!.render(<SplitLayout initialAsideShare={initialAsideShare}>The page</SplitLayout>)
    await vi.waitFor(() => expect(container.querySelector('main')).not.toBeNull())
    // Each width it is given, however soon it opens.
    const widths: string[] = []
    const watching = new MutationObserver(() => {
      const content = container.querySelector('[data-beside]')?.parentElement
      if (content) widths.push(content.style.width)
    })
    watching.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] })
    root!.render(<SplitLayout initialAsideShare={initialAsideShare} aside={<div data-beside>Beside</div>}>The page</SplitLayout>)
    // However slowly it opens, with others running.
    await vi.waitFor(() => expect(widths.at(-1)).not.toMatch(/px/), { timeout: 5000 })
    watching.disconnect()
    const opening = widths.find((width) => width.endsWith('px'))
    expect(opening).toBeDefined()
    // Its width all along was the one it came to.
    expect(Math.abs(parseFloat(opening!) - shown(container).parentElement!.getBoundingClientRect().width)).toBeLessThan(2)
  })

  it('hands focus back to what opened it as it goes, and to the page where that is gone', async () => {
    await page.viewport(1200, 600)
    frame()
    const view = (opener: boolean, beside: boolean) => (
      <SplitLayout aside={beside ? <button type="button" data-beside>Inside</button> : null}>
        {opener ? <button type="button" data-opener>Open</button> : 'The page'}
      </SplitLayout>
    )
    const found = (selector: string) => vi.waitFor(() => {
      const element = host!.querySelector<HTMLElement>(selector)
      if (!element) throw new Error(`No ${selector} yet`)
      return element
    })
    root!.render(view(true, false))
    const opener = await found('[data-opener]')
    opener.focus()
    root!.render(view(true, true))
    const inside = await found('[data-beside]')
    // Opened from a control that stays, which keeps focus.
    expect(document.activeElement).toBe(opener)
    inside.focus()
    root!.render(view(true, false))
    await vi.waitFor(() => expect(document.activeElement).toBe(opener))
    // Gone, all the way, before it is opened again.
    await vi.waitFor(() => expect(host!.querySelector('[data-beside]')).toBeNull())

    root!.render(view(false, true))
    ;(await found('[data-beside]')).focus()
    root!.render(view(false, false))
    const main = host!.querySelector('main')!
    await vi.waitFor(() => expect(document.activeElement).toBe(main))
    // Focusable only while it has focus so: a click in it afterwards is the browser's to place,
    // so that the keys scroll what was clicked.
    main.blur()
    expect(main.hasAttribute('tabindex')).toBe(false)
  })
})
