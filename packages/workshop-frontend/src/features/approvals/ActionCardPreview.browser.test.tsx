/* eslint-disable react/react-in-jsx-scope */
// Classic Workshop approval card rendering in real Chromium: shared @gadgets/ui ActionCardFrame in
// ReviewRequest and PendingChangesTray, per-mount nonced CSP blocking gatekeeper scripts, observed
// auto-resize from initial height, live theme updates, Exact request disclosure, restricted-mode
// bypass, and keyboard-focus preservation across async Try again retries.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import type { ActionLogEntry } from '@gadgets/workshop-shared/api'
import { ReviewRequest } from './ReviewRequest'
import { PendingChangesTray } from './PendingChangesTray'
import type { PendingChange, PendingChangeGroup } from './pendingChangeGroups'
import '../../styles.css'

const SAMPLE_CARD =
  '<style>.c{padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.ttl{margin:0;font-weight:600}</style>' +
  '<div class="c"><p class="ttl">ENG-42: Fix webhook retries</p><p>Retry with exponential backoff.</p></div>'

function pendingAction(id: number): PendingChange {
  return {
    id,
    gatekeeperId: 7,
    resourceTitle: 'Linear · Engineering',
    createdAt: new Date(Date.now() - 60_000),
    state: 'pending',
    type: 'action',
    origin: 'open-chat',
    description: {
      title: 'Create issue: Fix webhook retries',
      description: 'Create issue in team **ENG**.',
      implementsRevert: false,
      autoApprovable: false,
      fields: [
        { label: 'Title', kind: 'inline', value: 'Fix webhook retries' },
        { label: 'Token', kind: 'inline', value: 'verbatim-audit-991' },
      ],
    },
  } as PendingChange
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  container.style.width = '640px'
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('data-mode')
})

it('renders gatekeeper card HTML in an opaque nonced sandbox inside ReviewRequest and tucks verbatim fields under Exact request', async () => {
  const escaped = vi.fn<() => void>()
  const onMsg = (e: MessageEvent) => {
    if (e.data === 'pwned') escaped()
  }
  window.addEventListener('message', onMsg)
  try {
    const hostile =
      `${SAMPLE_CARD}<script>parent.postMessage("pwned","*")</script>` +
      `<img src="data:image/gif;base64,invalid" onerror="parent.postMessage('pwned','*')">`
    const loadActionCard = vi.fn<(actionId: number) => Promise<string | null>>(async () => hostile)

    await act(async () => root.render(
      <ReviewRequest
        record={pendingAction(11) as ActionLogEntry}
        expanded={true}
        processing={false}
        onToggle={() => {}}
        loadActionCard={loadActionCard}
        decide={{ onApprove: () => {}, onReject: () => {} }}
      />,
    ))

    const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    // Shared ActionCardFrame starts at MIN_HEIGHT (24px); waiting until it resizes above 60px
    // proves the host bootstrap ran and laid out the rendered card HTML before asserting isolation.
    await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 60)
    const renderedHeight = Number.parseFloat(iframe.style.height)
    expect(renderedHeight).toBeGreaterThan(60)
    expect(renderedHeight).toBeLessThan(200)
    expect(loadActionCard).toHaveBeenCalledWith(11)
    expect(escaped).not.toHaveBeenCalled()

    // Verbatim fields stay tucked under Exact request until opened.
    expect(container.textContent).not.toContain('verbatim-audit-991')
    const exactBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Exact request'))
    expect(exactBtn).toBeDefined()
    await act(async () => { await userEvent.click(exactBtn!) })
    expect(container.textContent).toContain('verbatim-audit-991')

    // Live theme switch updates the frame without reloading it.
    document.documentElement.dataset.mode = 'dark'
    await new Promise(r => setTimeout(r, 80))
    expect(container.querySelector('iframe')).toBe(iframe)
  } finally {
    window.removeEventListener('message', onMsg)
  }
})

it('never calls loadActionCard or mounts an iframe in restricted mode and keeps verbatim fields open', async () => {
  const loadActionCard = vi.fn<(actionId: number) => Promise<string | null>>(async () => SAMPLE_CARD)
  await act(async () => root.render(
    <ReviewRequest
      record={pendingAction(12) as ActionLogEntry}
      restricted={true}
      expanded={true}
      processing={false}
      onToggle={() => {}}
      loadActionCard={loadActionCard}
      decide={{ onApprove: () => {}, onReject: () => {} }}
    />,
  ))

  expect(container.textContent).toContain('verbatim-audit-991')
  expect(container.querySelectorAll('iframe')).toHaveLength(0)
  expect(loadActionCard).not.toHaveBeenCalled()
})

it('shows an inline error with Try again and keeps keyboard focus through async retry into Exact request', async () => {
  let calls = 0
  const retryResult = Promise.withResolvers<string | null>()
  const loadActionCard = vi.fn<(actionId: number) => Promise<string | null>>(async () => {
    calls++
    if (calls === 1) throw new Error('Connection restarting.')
    return retryResult.promise
  })

  await act(async () => root.render(
    <ReviewRequest
      record={pendingAction(13) as ActionLogEntry}
      expanded={true}
      processing={false}
      onToggle={() => {}}
      loadActionCard={loadActionCard}
      decide={{ onApprove: () => {}, onReject: () => {} }}
    />,
  ))

  const retryBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Try again'),
  )
  expect(container.textContent).toContain('Connection restarting.')
  expect(container.textContent).toContain('verbatim-audit-991')

  // Pressing Enter keeps focus on the retry control while the retry is in flight (never BODY),
  // then hands focus to Exact request once the card mounts.
  retryBtn.focus()
  expect(document.activeElement).toBe(retryBtn)
  await act(async () => { await userEvent.keyboard('{Enter}') })
  expect(retryBtn.textContent?.trim()).toBe('Retrying…')
  expect(document.activeElement).toBe(retryBtn)

  await act(async () => {
    retryResult.resolve(SAMPLE_CARD)
    await retryResult.promise
  })
  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 60)
  const exactBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Exact request'))
  expect(exactBtn).toBeDefined()
  expect(document.activeElement).toBe(exactBtn)
  expect(loadActionCard).toHaveBeenCalledTimes(2)
})

it('wires loadActionCard through PendingChangesTray when a pending item is expanded', async () => {
  const loadActionCard = vi.fn<(actionId: number) => Promise<string | null>>(async () => SAMPLE_CARD)
  const entry = pendingAction(14)
  const groups: PendingChangeGroup[] = [{
    gatekeeperId: 7,
    title: 'Linear · Engineering',
    entries: [entry],
    hasCreation: false,
  }]

  await act(async () => root.render(
    <PendingChangesTray
      groups={groups}
      rules={{ isEnabled: () => false, restricted: false }}
      vendorIdByGatekeeper={new Map()}
      vendorBranding={new Map()}
      loadActionCard={loadActionCard}
      actions={{
        processing: new Set(),
        onApprove: () => {},
        onReject: () => {},
        onAlwaysApprove: () => {},
        onRetry: () => {},
        onManageRules: () => {},
        canApprove: () => true,
      }}
    />,
  ))

  const groupBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Linear'))
  expect(groupBtn).toBeDefined()
  await act(async () => { await userEvent.click(groupBtn!) })
  const actionBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Fix webhook retries')),
  )
  await act(async () => { await userEvent.click(actionBtn) })

  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 60)
  expect(loadActionCard).toHaveBeenCalledWith(14)
})
