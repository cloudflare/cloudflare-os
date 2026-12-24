/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import '@/styles.css'
import { AppShell } from './AppShell'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const mount = (end: { onWidthChange: (width: number) => void; onDragAway: () => void; initialWidth?: number }) => {
  host = document.createElement('div')
  host.style.cssText = 'position: fixed; inset: 0'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(
    <AppShell sidebar={() => <nav>Sidebar</nav>} end={{ content: <aside aria-label="Library">The list</aside>, defaultWidth: 248, ...end }}>
      The page
    </AppShell>,
  )
}

const libraryWidth = () => document.querySelector('aside[aria-label="Library"]')!.getBoundingClientRect().width
const handle = () => page.getByRole('separator', { name: 'Resize library' })

describe('AppShell, with something along the far edge', () => {
  it('is as wide as it was left, wider a step for each arrow towards the page, and as it started on a double click', async () => {
    await page.viewport(1280, 720)
    const onWidthChange = vi.fn<(width: number) => void>()
    mount({ onWidthChange, onDragAway: () => {}, initialWidth: 300 })
    await vi.waitFor(() => expect(libraryWidth()).toBe(300))

    ;(await handle().element() as HTMLElement).focus()
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    await vi.waitFor(() => expect(libraryWidth()).toBe(316))
    expect(onWidthChange).toHaveBeenLastCalledWith(316)
    await userEvent.keyboard('{ArrowRight}')
    await vi.waitFor(() => expect(libraryWidth()).toBe(308))

    await userEvent.dblClick(handle())
    await vi.waitFor(() => expect(libraryWidth()).toBe(248))
    expect(onWidthChange).toHaveBeenLastCalledWith(248)
  })

  it('stays within its limits from the keyboard', async () => {
    await page.viewport(1280, 720)
    mount({ onWidthChange: () => {}, onDragAway: () => {}, initialWidth: 900 })
    await vi.waitFor(() => expect(libraryWidth()).toBe(400))
    ;(await handle().element() as HTMLElement).focus()
    await userEvent.keyboard('{ArrowLeft}')
    await vi.waitFor(() => expect(libraryWidth()).toBe(400))
  })

  it('is put away when dragged well past its narrowest and let go there, keeping the width it had', async () => {
    await page.viewport(1280, 720)
    const onDragAway = vi.fn<() => void>()
    const onWidthChange = vi.fn<(width: number) => void>()
    mount({ onWidthChange, onDragAway })
    await vi.waitFor(() => expect(libraryWidth()).toBe(248))
    const box = (await handle().element() as HTMLElement).getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    const target = handle().element() as HTMLElement
    // A pointer made up here has nothing to capture.
    Object.assign(target, { setPointerCapture: () => {}, hasPointerCapture: () => false })
    const pointer = (type: string, dx: number) => target.dispatchEvent(new PointerEvent(type, { clientX: x + dx, clientY: y, pointerId: 1, bubbles: true, button: 0, pointerType: 'mouse' }))
    pointer('pointerdown', 0)
    for (const dx of [40, 120, 200]) pointer('pointermove', dx)
    pointer('pointerup', 200)
    await vi.waitFor(() => expect(onDragAway).toHaveBeenCalledOnce())
    expect(onWidthChange).not.toHaveBeenCalled()
  })
})
