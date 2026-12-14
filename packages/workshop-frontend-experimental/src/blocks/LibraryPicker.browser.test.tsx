/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import '@/styles.css'
import { LibraryPicker, type LibraryPickerProps } from './LibraryPicker'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const mount = (props: Omit<LibraryPickerProps, 'onSelect'>) => {
  host = document.createElement('div')
  host.className = 'flex justify-end p-16'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(<LibraryPicker {...props} onSelect={() => {}} align="end" />)
  return host
}

describe('LibraryPicker, with nothing in the library', () => {
  it('is disabled, and says why when clicked, opening no menu', async () => {
    const container = mount({ items: [] })
    const button = await vi.waitFor(() => {
      const found = container.querySelector('button')
      expect(found).not.toBeNull()
      return found!
    })
    expect(button.getAttribute('aria-disabled')).toBe('true')

    // Forced: Playwright waits for an `aria-disabled` button to be enabled.
    await userEvent.click(button, { force: true })
    await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('Nothing in the library yet'))
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  it('opens as usual while the library is still being read', async () => {
    const container = mount({ items: [], reading: true })
    const button = await vi.waitFor(() => {
      const found = container.querySelector('button')
      expect(found).not.toBeNull()
      return found!
    })
    expect(button.getAttribute('aria-disabled')).toBeNull()
  })
})
