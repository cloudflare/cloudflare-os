/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import type { GadgetLookChange } from '@/prefs/preferenceFields'
import { GadgetIcon } from '@/components/GadgetIcon'
import { AppPinIcon } from './AppPinIcon'
import { GadgetIconPicker } from './GadgetIconPicker'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const flush = () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  return promise
}

const CUSTOM = {
  paths: [
    'M6 2H18A4 4 0 0 1 22 6V18A4 4 0 0 1 18 22H6A4 4 0 0 1 2 18V6A4 4 0 0 1 6 2Z',
    'M8 8V14',
    'M12 8V12',
    'M16 8V16',
  ],
}

it('renders custom stroke paths as an outline svg directly and inside AppPinIcon tiles', async () => {
  root.render(
    <>
      <div data-testid="tile">
        <AppPinIcon look={{ icon: 'custom', color: 'contrast', custom: CUSTOM }} />
      </div>
      <div data-testid="bare">
        <GadgetIcon icon="custom" color="blue" custom={CUSTOM} className="size-4" />
      </div>
      <div data-testid="fallback">
        <GadgetIcon icon="custom" color="teal" />
      </div>
    </>,
  )
  await flush()

  const tile = container.querySelector('[data-testid="tile"]')!
  expect(tile.firstElementChild?.tagName).toBe('SPAN')
  const tileSvg = tile.querySelector('svg')!
  expect(tileSvg.getAttribute('fill')).toBe('none')
  expect(tileSvg.getAttribute('stroke-width')).toBe('1.5')
  expect(tileSvg.querySelectorAll('path')).toHaveLength(CUSTOM.paths.length)

  const bare = container.querySelector('[data-testid="bare"]')!
  expect(bare.firstElementChild?.tagName).toBe('svg')
  expect(bare.firstElementChild?.getAttribute('class')).toContain('text-(--color-gadget-blue)')

  const fallback = container.querySelector('[data-testid="fallback"]')!
  expect(fallback.querySelector('svg')).not.toBeNull()
})

it('renders the Custom swatch full-width across the wide grid and emits partial icon/color patches', async () => {
  const onLookChange = vi.fn<(change: GadgetLookChange) => void>()
  root.render(
    <GadgetIconPicker
      look={{ icon: 'custom', color: 'contrast', custom: CUSTOM }}
      onLookChange={onLookChange}
    />,
  )
  await flush()

  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Gadget icon"]')!
  trigger.click()
  await flush()

  const customSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Custom"]')!
  expect(customSwatch).not.toBeNull()
  expect(customSwatch.getAttribute('aria-checked')).toBe('true')

  const boardSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Board"]')!
  // Custom swatch spans the full wide grid instead of being clamped to a square 44px cell.
  expect(customSwatch.getBoundingClientRect().width).toBeGreaterThan(boardSwatch.getBoundingClientRect().width * 3)

  boardSwatch.click()
  await flush()
  expect(onLookChange).toHaveBeenLastCalledWith({ icon: 'kanban' })

  const tealSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Teal"]')!
  tealSwatch.click()
  await flush()
  expect(onLookChange).toHaveBeenLastCalledWith({ color: 'teal' })
})

it('omits the Custom swatch when no custom artwork exists', async () => {
  root.render(
    <GadgetIconPicker
      look={{ icon: 'kanban', color: 'contrast' }}
      onLookChange={() => {}}
      startsOpen
    />,
  )
  await flush()

  expect(document.body.querySelector('[role="menuitemradio"][aria-label="Custom"]')).toBeNull()
})

it('renders the loading trace while generating and reveals custom paths once generated', async () => {
  root.render(<GadgetIcon icon="kanban" color="contrast" generating />)
  await flush()

  const loadingSvg = container.querySelector('svg[data-icon-generating]')!
  expect(loadingSvg).not.toBeNull()
  expect(loadingSvg.querySelector('.gadget-icon-trace')).not.toBeNull()

  root.render(<GadgetIcon icon="custom" color="contrast" custom={CUSTOM} />)
  await flush()

  expect(container.querySelector('svg[data-icon-generating]')).toBeNull()
  const revealedSvg = container.querySelector('svg')!
  expect(revealedSvg.getAttribute('class')).toContain('icon-custom-reveal')
  expect(revealedSvg.querySelectorAll('path')).toHaveLength(CUSTOM.paths.length)
})

it('brings the icon into view when opened from elsewhere, so that its menu is seen', async () => {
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
})
