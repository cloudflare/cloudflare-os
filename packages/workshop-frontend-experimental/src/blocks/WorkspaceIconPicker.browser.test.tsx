/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceLookChange } from '@/prefs/preferenceFields'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { WorkspaceIconPicker } from './WorkspaceIconPicker'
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
  layers: ['M1 1H31V29H1Z', 'M5 8H27V27H5Z'],
  marks: 'M12 16A4 4 0 1 0 20 16A4 4 0 1 0 12 16Z',
}

it('renders custom workspace artwork without initials and falls back to folder when artwork is absent', async () => {
  root.render(
    <>
      <div data-testid="custom">
        <WorkspaceIcon label="SD" shape="custom" color="orange" custom={CUSTOM} />
      </div>
      <div data-testid="fallback">
        <WorkspaceIcon label="SD" shape="custom" color="orange" />
      </div>
    </>,
  )
  await flush()

  const customEl = container.querySelector('[data-testid="custom"]')!
  expect(customEl.querySelector('text')).toBeNull()
  expect(customEl.querySelectorAll('path').length).toBeGreaterThanOrEqual(4)

  const fallbackEl = container.querySelector('[data-testid="fallback"]')!
  expect(fallbackEl.querySelector('text')?.textContent).toBe('SD')
})

it('shows the Custom swatch when generated artwork exists and emits partial shape/color patches', async () => {
  const onLookChange = vi.fn<(change: WorkspaceLookChange) => void>()
  root.render(
    <WorkspaceIconPicker
      label="SD"
      look={{ shape: 'custom', color: 'teal', custom: CUSTOM }}
      onLookChange={onLookChange}
    />,
  )
  await flush()

  const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Workspace icon"]')!
  expect(trigger.querySelector('text')).toBeNull()
  trigger.click()
  await flush()

  const customSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Custom"]')
  expect(customSwatch).not.toBeNull()
  expect(customSwatch?.getAttribute('aria-checked')).toBe('true')

  const rocketSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Rocket"]')!
  rocketSwatch.click()
  await flush()
  expect(onLookChange).toHaveBeenLastCalledWith({ shape: 'rocket' })

  const blueSwatch = document.body.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Blue"]')!
  blueSwatch.click()
  await flush()
  expect(onLookChange).toHaveBeenLastCalledWith({ color: 'blue' })
})
