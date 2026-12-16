/* eslint-disable react/react-in-jsx-scope */
// ActionCard & ActionCardFrame behavior in real Chromium: static Kumo-themed sandboxed iframe,
// nonced CSP blocking gatekeeper scripts and inline handlers, auto-height + live theme updates,
// focus-preserving Preview toggle with zero iframe while collapsed, restricted-mode suppression
// of previews across all states, 390px long-status wrapping, and sidebar tile activation.

import { useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { ActionCard } from './ActionCard'
import '@/styles.css'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  document.documentElement.dataset.mode = 'light'
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  root.unmount()
  container.remove()
})

const SAMPLE_CARD_HTML = '<style>.c{padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.ttl{margin:0;font-size:15px;font-weight:600}.body{margin:8px 0 0;font-size:14px}</style><div class="c"><p class="ttl">Export board as PDF</p><p class="body">Adds PDF export to the gadget menu.</p></div>'

const SAMPLE_FIELDS = [
  { label: 'Issue ID', kind: 'inline' as const, value: '99812' },
  { label: 'New state', kind: 'inline' as const, value: 'In progress' },
]

const StatefulCard = ({
  initialCardOpen = false,
  restricted = false,
  suppressPreview = false,
  cardHtml = SAMPLE_CARD_HTML,
  state = 'pending',
}: {
  initialCardOpen?: boolean
  restricted?: boolean
  suppressPreview?: boolean
  cardHtml?: string
  state?: 'pending' | 'approved'
}) => {
  const [open, setOpen] = useState(false)
  const [cardOpen, setCardOpen] = useState(initialCardOpen)
  const common = {
    title: 'Move GADGETS-104 to In progress',
    description: 'Change the state of **GADGETS-104**.',
    fields: SAMPLE_FIELDS,
    cardHtml,
    cardOpen,
    onCardToggle: () => setCardOpen((was) => !was),
    open,
    onToggle: () => setOpen((was) => !was),
    restricted,
    suppressPreview,
  }
  return state === 'approved'
    ? <ActionCard {...common} state="approved" resolution="Approved by Ada" />
    : <ActionCard {...common} state="pending" onApprove={() => {}} onDeny={() => {}} />
}

it('offers Preview before lazy cardHtml loads and mounts the iframe once opened', async () => {
  const LazyCard = () => {
    const [open, setOpen] = useState(false)
    const [cardOpen, setCardOpen] = useState(false)
    const [html, setHtml] = useState<string>()
    return (
      <ActionCard
        title="Lazy RPC card"
        description="Rendered on demand."
        fields={SAMPLE_FIELDS}
        hasCardPreview={true}
        cardHtml={html}
        cardOpen={cardOpen}
        onCardToggle={() => {
          setCardOpen((was) => !was)
          if (!html) setHtml(SAMPLE_CARD_HTML)
        }}
        open={open}
        onToggle={() => setOpen((was) => !was)}
        state="pending"
        onApprove={() => {}}
        onDeny={() => {}}
      />
    )
  }
  root.render(<LazyCard />)
  const previewBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Preview')),
  )
  expect(container.querySelector('iframe')).toBeNull()
  previewBtn.focus()
  previewBtn.click()
  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  expect(document.activeElement).toBe(previewBtn)
  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 40)
})

it('mounts no iframe while collapsed, preserves focus on toggle, auto-sizes, and keeps Exact request independent', async () => {
  root.render(<StatefulCard initialCardOpen={false} />)

  const previewBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Preview')),
  )
  expect(previewBtn.getAttribute('aria-expanded')).toBe('false')
  expect(container.querySelector('iframe')).toBeNull()
  expect(container.textContent).not.toContain('99812')

  // Focus and toggle open — the same button stays mounted and focused while the iframe mounts and resizes.
  previewBtn.focus()
  expect(document.activeElement).toBe(previewBtn)
  previewBtn.click()

  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  expect(document.activeElement).toBe(previewBtn)
  expect(previewBtn.getAttribute('aria-expanded')).toBe('true')
  expect(previewBtn.textContent).toContain('Hide preview')

  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 40)
  expect(container.textContent).not.toContain('99812')

  // Open Exact request — literal audit ID becomes visible and wires into Approve's aria-describedby.
  const exactToggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Exact request'))
  expect(exactToggle).toBeDefined()
  exactToggle!.click()
  await vi.waitUntil(() => container.textContent?.includes('99812'))

  const approve = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Approve')
  expect(approve?.getAttribute('aria-describedby') ?? '').toContain('-request')

  // Collapse again — iframe unmounts and focus remains on the trigger.
  previewBtn.click()
  await vi.waitUntil(() => container.querySelector('iframe') === null)
  expect(document.activeElement).toBe(previewBtn)
})

it('blocks injected scripts and inline event handlers inside cardHtml via per-mount CSP nonce', async () => {
  const escaped = vi.fn<() => void>()
  const onMessage = (event: MessageEvent) => {
    if (event.data === 'xss-ran') escaped()
  }
  window.addEventListener('message', onMessage)
  try {
    const hostile = `${SAMPLE_CARD_HTML}<script>parent.postMessage("xss-ran","*")</script><img src="data:image/gif;base64,invalid" onerror="parent.postMessage('xss-ran','*')"><form name="body"></form>`
    root.render(<StatefulCard initialCardOpen={true} cardHtml={hostile} />)

    const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
    // Host resize bootstrap still runs even with `<form name="body">` clobbering attempt.
    await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 40)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(escaped).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('message', onMessage)
  }
})

it('suppresses both cardHtml and sidebar previews in restricted mode and while workspace policy is loading', async () => {
  const onOpen = vi.fn<() => void>()
  root.render(
    <>
      <StatefulCard initialCardOpen={true} restricted />
      <StatefulCard initialCardOpen={true} restricted state="approved" />
      <StatefulCard initialCardOpen={true} suppressPreview />
      <ActionCard
        title="Edit Google Doc"
        description="Replace text in tab **Goals**."
        fields={[{ label: 'Text', kind: 'text', value: 'Secret edit' }]}
        sidebarPreview={{ headline: 'Replace text in tab Goals', detail: 'Gadgets Q1 plan', onOpen }}
        open={false}
        onToggle={() => {}}
        state="pending"
        restricted
        onApprove={() => {}}
        onDeny={() => {}}
      />
    </>,
  )

  await vi.waitUntil(() => container.textContent?.includes('99812'))
  expect(container.textContent).toContain('This workspace has read sensitive data')
  expect(container.querySelectorAll('iframe')).toHaveLength(0)
  expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Replace text in tab Goals'))).toBe(false)
  expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Preview'))).toBe(false)
})

it('keeps long workflow status badges inside a 390px card without horizontal overflow', async () => {
  const longStatus = 'Waiting for external vendor security and compliance architecture sign-off review'
  const cardHtml = `<style>.c{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5)}.top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}.loz{display:inline-flex;min-width:0;max-width:100%;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;overflow-wrap:anywhere}</style><div class="c"><div class="top"><span>ENG-42</span><span class="loz">${longStatus}</span></div></div>`
  container.style.width = '390px'
  root.render(<StatefulCard initialCardOpen={true} cardHtml={cardHtml} />)

  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 40)
  expect(iframe.getBoundingClientRect().width).toBeLessThanOrEqual(390)
  const previewBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Hide preview'))
  expect(previewBtn).toBeDefined()
  expect(previewBtn!.getBoundingClientRect().right).toBeLessThanOrEqual(390)
})

it('opens the sidebar preview when clicking the Tier 3 sidebar tile', async () => {
  const onOpen = vi.fn<() => void>()
  root.render(
    <ActionCard
      title="Edit Google Doc"
      description="Replace text in tab **Goals**."
      fields={[{ label: 'Text', kind: 'text', value: 'Bring resource cards to chat.' }]}
      sidebarPreview={{ headline: 'Replace text in tab Goals', detail: 'Gadgets Q1 plan', onOpen }}
      open={false}
      onToggle={() => {}}
      state="queued"
    />,
  )
  const tile = await vi.waitUntil(() => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Replace text in tab Goals')))
  tile.click()
  expect(onOpen).toHaveBeenCalledOnce()
})

it('moves focus to the Request trigger when pressing Enter on Preview resolves to no card', async () => {
  const NullCard = () => {
    const [hasPreview, setHasPreview] = useState(true)
    const [cardOpen, setCardOpen] = useState(false)
    const [open, setOpen] = useState(false)
    return (
      <ActionCard
        title="Push branch"
        description="Push 1 commit to feature."
        fields={[{ label: 'Branch', kind: 'inline', value: 'feature' }]}
        hasCardPreview={hasPreview}
        cardOpen={cardOpen}
        onCardToggle={() => {
          setCardOpen(true)
          setHasPreview(false)
        }}
        open={open}
        onToggle={() => setOpen((was) => !was)}
        state="queued"
      />
    )
  }
  root.render(<NullCard />)

  const previewBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Preview')),
  )
  previewBtn.focus()
  expect(document.activeElement).toBe(previewBtn)
  await userEvent.keyboard('{Enter}')

  const requestBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Request'),
  )
  expect(document.activeElement).toBe(requestBtn)
})

it('shows an inline error and Try again action when an expanded preview fails to load', async () => {
  const onRetry = vi.fn<() => void>()
  root.render(
    <ActionCard
      title="Create pull request"
      description="Open PR #42."
      fields={[{ label: 'Title', kind: 'inline', value: 'Fix retries' }]}
      hasCardPreview
      cardOpen
      cardError="Connection restarting."
      onCardRetry={onRetry}
      onCardToggle={() => {}}
      open={false}
      onToggle={() => {}}
      state="queued"
    />,
  )

  const retryBtn = await vi.waitUntil(() =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again'),
  )
  expect(container.textContent).toContain('Connection restarting.')
  expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('Hide preview'))).toBe(true)
  retryBtn.click()
  expect(onRetry).toHaveBeenCalledOnce()
})

it('stacks long file-path attribute labels cleanly inside a 390px card without crushing the comment', async () => {
  const cardHtml = `<style>.c{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5)}.attrs{display:grid;grid-template-columns:minmax(0,max-content) minmax(0,1fr);gap:6px 16px;margin:0;font-size:13px;line-height:18px}.attrs dt{min-width:0;max-width:180px;overflow-wrap:anywhere}.attrs dd{margin:0;min-width:0;overflow-wrap:anywhere}@media (max-width:420px){.attrs{grid-template-columns:minmax(0,1fr);gap:2px 0}.attrs dt{max-width:none}}</style><div class="c"><dl class="attrs"><dt>packages/workshop-frontend-experimental/src/chat/ChatPane.browser.test.tsx:42 (new)</dt><dd>Check null guard before dereferencing the response body.</dd></dl></div>`
  container.style.width = '390px'
  root.render(<StatefulCard initialCardOpen={true} cardHtml={cardHtml} />)

  const iframe = await vi.waitUntil(() => container.querySelector('iframe'))
  await vi.waitUntil(() => Number.parseFloat(iframe.style.height) > 70)
  expect(iframe.getBoundingClientRect().width).toBeLessThanOrEqual(390)
})
