/* eslint-disable react/react-in-jsx-scope */
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import '@/styles.css'
import { DropdownMenu } from '@gadgets/ui'
import { MoreHorizontalIcon } from '@/components/icons'
import type { DrawnGadgetLook } from '@/components/gadgetLook'
import { GadgetLookSubmenu } from './GadgetIconPicker'

it('changes the icon from a menu: a colour keeps it open, a picture is done', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onLookChange = vi.fn<(look: DrawnGadgetLook) => Promise<void>>(async () => {})
  try {
    root.render(
      <DropdownMenu icon={MoreHorizontalIcon} aria-label="More for Budget">
        <GadgetLookSubmenu look={{ icon: 'wallet', color: 'contrast' }} onLookChange={onLookChange} />
      </DropdownMenu>,
    )
    await userEvent.click(page.getByRole('button', { name: 'More for Budget' }))
    await userEvent.click(page.getByRole('menuitem', { name: 'Change icon' }))

    await userEvent.click(page.getByRole('menuitemradio', { name: 'Green' }))
    expect(onLookChange).toHaveBeenLastCalledWith({ icon: 'wallet', color: 'green' })
    // Seen on the pictures at once, before the gadget says it.
    await expect.element(page.getByRole('menuitemradio', { name: 'Green' })).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(page.getByRole('menuitemradio', { name: 'Checklist' }))
    expect(onLookChange).toHaveBeenLastCalledWith({ icon: 'checklist', color: 'green' })
    await expect.poll(() => document.querySelector('[role="menu"]')).toBeNull()
  } finally {
    root.unmount()
    host.remove()
  }
})
