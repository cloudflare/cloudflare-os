import { useEffect, useRef } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { SidebarChat, SidebarModel } from './sidebarModel'
import type { OpenLocation } from './useOpenLocation'

/** Shortcut labels for tooltips, in the platform's notation. */
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
export const SHORTCUTS = {
  newChat: MAC ? '⇧⌘O' : 'Ctrl+Shift+O',
  search: MAC ? '⌘K' : 'Ctrl+K',
  toggleSidebar: MAC ? '⌘B' : 'Ctrl+B',
  nextAttention: MAC ? '⌥⇧↓' : 'Alt+Shift+↓',
}

type Target = { chat: SidebarChat; run: boolean }

/**
 * Every chat that needs the user, in the order Alt+Shift+↓ visits them: those waiting on someone,
 * then those with unread messages, each in sidebar order.
 */
const attentionOrder = (model: SidebarModel): Target[] => {
  const all: Target[] = [
    ...[...model.pinned, ...model.projects].flatMap((project) => [
      ...project.chats.map((chat) => ({ chat, run: false })),
      ...project.runs?.agents.flatMap((agent) => agent.runs.map((chat) => ({ chat, run: true }))) ?? [],
    ]),
    ...model.chats.flatMap((item) => item.chat ? [{ chat: item.chat, run: false }] : []),
  ]
  return [...all.filter((t) => t.chat.waiting), ...all.filter((t) => !t.chat.waiting && t.chat.unread > 0)]
}

// In a field with text, Option+Shift+arrows extend the selection on macOS; an empty composer is
// where the key is most wanted, so only a field with text keeps it.
const holdsText = (target: EventTarget | null) =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    ? target.value !== ''
    : target instanceof HTMLElement && target.isContentEditable && (target.textContent ?? '') !== ''

/**
 * The sidebar's keys. New chat is ⇧⌘O / Ctrl+Shift+O, as in the ChatGPT and Claude web apps,
 * because browsers keep ⌘N / Ctrl+N for a new window. Alt+Shift+↓ (and ↑) moves to the next (or
 * previous) chat that needs attention, as Slack's next-unread key does. ⌘B and ⌘K are AppShell's.
 */
export const useSidebarKeys = (model: SidebarModel, open: OpenLocation) => {
  const navigate = useNavigate()
  const latest = useRef({ model, open })
  latest.current = { model, open }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An editor that handled the key (CodeMirror's Alt+Shift+↓ copies a line) keeps it.
      if (e.defaultPrevented || e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        void navigate({ to: '/' })
        return
      }
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')
        && !holdsText(e.target)) {
        const targets = attentionOrder(latest.current.model)
        if (targets.length === 0) return
        e.preventDefault()
        const { open: current } = latest.current
        const shown = current.agent ?? current.chat
        const index = targets.findIndex(({ chat }) => chat.workspaceId === current.workspaceId && chat.chatId === shown)
        const step = e.key === 'ArrowDown' ? 1 : -1
        const next = index === -1
          ? (step === 1 ? targets[0] : targets[targets.length - 1])
          : targets[(index + step + targets.length) % targets.length]
        void navigate({
          to: '/workspace/$id',
          params: { id: next.chat.workspaceId },
          search: next.run ? { agent: next.chat.chatId } : { chat: next.chat.chatId },
        })
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [navigate])
}
