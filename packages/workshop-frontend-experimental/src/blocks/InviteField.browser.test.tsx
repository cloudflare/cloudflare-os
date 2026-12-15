/* eslint-disable react/react-in-jsx-scope */
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { InviteField } from './InviteField'

it('keeps a directory choice while sending is disabled and waits for an explicit invite', async () => {
  const onInvite = vi.fn<(id: string) => void>()
  const person = { id: 'ada@example.com', name: 'Ada' }
  const Field = ({ disabled }: { disabled: boolean }) => {
    const [value, setValue] = useState('Ada')
    return (
      <InviteField value={value} onValueChange={setValue} onInvite={onInvite} pending={false}
        disabled={disabled} suggestions={{ people: [person], searching: false, failed: false }} />
    )
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    root.render(<Field disabled />)
    const input = page.getByRole('combobox')
    await userEvent.click(input)
    await userEvent.click(page.getByRole('option'))
    await expect.element(input).toHaveValue(person.id)
    root.render(<Field disabled={false} />)
    const invite = page.getByRole('button', { name: 'Invite' })
    await expect.element(invite).toBeEnabled()
    expect(onInvite).not.toHaveBeenCalled()
    await userEvent.click(invite)
    expect(onInvite).toHaveBeenCalledExactlyOnceWith(person.id)
  } finally {
    root.unmount()
    host.remove()
  }
})
