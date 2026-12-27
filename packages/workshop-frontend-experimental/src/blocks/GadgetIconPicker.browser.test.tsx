/* eslint-disable react/react-in-jsx-scope */
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { page } from 'vitest/browser'
import { GadgetIconPicker } from './GadgetIconPicker'

it('brings the icon into view when opened from elsewhere, so that its menu is seen', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    // A settings page scrolled down past its header, as when Change icon is asked from the sidebar.
    root.render(
      <div data-testid="page" style={{ height: 300, overflow: 'auto' }}>
        <GadgetIconPicker key={1} look={{ icon: 'wallet', color: 'contrast' }} onLookChange={() => {}} />
        <div style={{ height: 2000 }} />
      </div>,
    )
    await expect.element(page.getByTestId('page')).toBeInTheDocument()
    const scroller = page.getByTestId('page').element() as HTMLElement
    scroller.scrollTop = 1500
    expect(scroller.scrollTop).toBe(1500)
    root.render(
      <div data-testid="page" style={{ height: 300, overflow: 'auto' }}>
        <GadgetIconPicker key={2} look={{ icon: 'wallet', color: 'contrast' }} onLookChange={() => {}} startsOpen />
        <div style={{ height: 2000 }} />
      </div>,
    )
    await expect.element(page.getByRole('menu')).toBeInTheDocument()
    await expect.poll(() => scroller.scrollTop).toBeLessThan(100)
  } finally {
    root.unmount()
    host.remove()
  }
})
