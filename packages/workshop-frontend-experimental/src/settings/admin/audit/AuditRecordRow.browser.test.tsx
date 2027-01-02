/* eslint-disable react/react-in-jsx-scope */
// What a record's row says, and what it keeps for its details, in Chromium.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AdminAuditRecord } from '@gadgets/workshop-shared/api'
import { AuditRecordRow } from './AuditRecordRow'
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

const READ: AdminAuditRecord = {
  kind: 'workspace', at: new Date('2026-11-17T10:00:00Z'), admin: 'grace', sessionId: 's2', via: 'cli', workspaceId: 'ws-quarterly',
  workspaceOwner: 'linus', workspaceTitle: 'Quarterly report', method: 'getChat', args: { chatId: 3 }, reason: 'Their agent stopped answering',
  requested: 'content', access: 'content', exposed: 'content', grantId: 'grant-7f3a',
}

it('says what happened on the row, and names the API method only in its details, last before how the call came', async () => {
  await act(async () => root.render(<ul><AuditRecordRow record={READ} onFilterBy={() => {}} /></ul>))
  const toggle = container.querySelector<HTMLButtonElement>('li > button[aria-expanded="false"]')!
  expect(toggle.textContent).toContain('grace read a chat in Quarterly report')
  expect(toggle.textContent).toContain('Via CLI')
  expect(container.textContent).not.toContain('getChat')

  await act(async () => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  const details = document.getElementById(toggle.getAttribute('aria-controls')!)!
  const said = [...details.querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent])
  expect(said.slice(-2)).toEqual([['API method', 'getChat'], ['Via', 'CLI']])
})
