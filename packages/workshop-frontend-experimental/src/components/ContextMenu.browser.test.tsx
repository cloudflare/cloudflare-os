/* eslint-disable react/react-in-jsx-scope */
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { DropdownMenu } from '@gadgets/ui'
import '@/styles.css'
import { ContextMenu } from './ContextMenu'

let host: HTMLDivElement | undefined
let root: Root | undefined

afterEach(() => {
  root?.unmount()
  host?.remove()
  host = undefined
  root = undefined
})

const mount = (node: React.ReactElement) => {
  host = document.createElement('div')
  host.className = 'p-16'
  document.body.appendChild(host)
  root = createRoot(host)
  root.render(node)
  return host
}

describe('ContextMenu keyboard access', () => {
  it('opens on Shift+F10 from a focused control inside the trigger, and leaves text inputs alone', async () => {
    const onRename = vi.fn<() => void>()
    const container = mount(
      <ContextMenu
        aria-label="Row options"
        trigger={(
          <div>
            <button type="button">Row</button>
            <input aria-label="Title" />
          </div>
        )}
      >
        <DropdownMenu.Item onSelect={onRename}>Rename</DropdownMenu.Item>
      </ContextMenu>,
    )

    const button = await vi.waitFor(() => {
      const found = container.querySelector('button')
      expect(found).not.toBeNull()
      return found!
    })
    button.focus()
    await userEvent.keyboard('{Shift>}{F10}{/Shift}')

    const menu = await vi.waitFor(() => {
      const found = document.querySelector('[role="menu"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(menu.textContent).toContain('Rename')
    await userEvent.keyboard('{Escape}')
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull())

    const input = container.querySelector('input')!
    input.focus()
    await userEvent.keyboard('{Shift>}{F10}{/Shift}')
    input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
