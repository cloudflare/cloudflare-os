/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { SidebarView } from './sidebarPrefs'
import SidebarViewTabs from './SidebarViewTabs'
import '../../styles.css'

let host: HTMLDivElement | undefined, root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  host?.remove()
})

const render = async (view: SidebarView, width: number) => {
  host = document.body.appendChild(document.createElement('div'))
  host.style.width = `${width}px`
  root = createRoot(host)
  await act(async () => root!.render(<SidebarViewTabs view={view} onViewChange={() => {}} />))
}
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 400)))
const scrollArrows = () =>
  [...host!.querySelectorAll('[data-kumo-part="overflow-control"]')].filter(el => el.getAttribute('aria-hidden') === 'false')

it.each<SidebarView>(['projects', 'chats'])('shows no scroll arrow after the sidebar narrows, with %s selected', async (view) => {
  await render(view, 480)
  await settle()
  // Narrowed as a drag does, a step per frame, then left alone.
  for (let width = 460; width >= 220; width -= 20) {
    host!.style.width = `${width}px`
    await act(() => new Promise(requestAnimationFrame))
  }
  await settle()
  expect(scrollArrows()).toEqual([])
  const list = host!.querySelector('[role=tablist]')!
  expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth)
})
