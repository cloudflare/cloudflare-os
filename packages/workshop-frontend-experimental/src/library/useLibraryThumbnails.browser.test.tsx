/* eslint-disable react/react-in-jsx-scope */
// Visual Library thumbnails in a real browser: List-mode silence, viewport-gated fetches, owned
// fast-path vs shared resolution, theme switching, account-switch memory purge, and Sketch fallback.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { OutputSummary, OutputThumbnailStatus, OutputThumbnailTarget } from '@gadgets/workshop-shared/api'
import { TemplatePreview } from '@/blocks/TemplatePreview'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { clearOutputThumbnailCache } from './outputThumbnailCache'
import { useLibraryThumbnails } from './useLibraryThumbnails'

// Valid 1x1 lossless WebP pixel so Chromium fires <img> load cleanly.
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x0d, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
])

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  clearOutputThumbnailCache()
  document.documentElement.removeAttribute('data-mode')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  clearOutputThumbnailCache()
  document.documentElement.removeAttribute('data-mode')
})

const makeOutput = (overrides: Partial<OutputSummary> & Pick<OutputSummary, 'workspaceId' | 'workpieceId'>): OutputSummary => ({
  title: `Item ${overrides.workpieceId}`,
  workspaceTitle: 'Workspace',
  created: new Date(0),
  lastActive: new Date(1000),
  ...overrides,
})

const Harness = ({ outputs, enabled, gridKey }: { outputs: OutputSummary[]; enabled: boolean; gridKey?: string }) => {
  const { bytesOf, observeCard } = useLibraryThumbnails({ outputs, enabled })
  return (
    <div key={gridKey}>
      {outputs.map((output) => (
        <CardProbe
          key={`${output.workspaceId}:${output.workpieceId}`}
          output={output}
          bytes={bytesOf(output)}
          cardRef={observeCard(output)}
        />
      ))}
    </div>
  )
}

const CardProbe = ({ output, bytes, cardRef }: {
  output: OutputSummary
  bytes: Uint8Array | undefined
  cardRef: (el: HTMLElement | null) => void
}) => {
  const src = useObjectUrl(bytes, 'image/webp')
  return (
    <div ref={cardRef} data-card={`${output.workspaceId}:${output.workpieceId}`} style={{ width: 200, height: 150 }}>
      <TemplatePreview src={src} mat />
    </div>
  )
}

it('makes zero thumbnail RPCs when disabled (List mode)', async () => {
  const resolveOutputThumbnails = vi.fn<(targets: OutputThumbnailTarget[]) => Promise<OutputThumbnailStatus[]>>(async () => [])
  const getOutputThumbnail = vi.fn<(workspaceId: string, workpieceId: number, digest: string, dark?: boolean) => Promise<Uint8Array | null>>(async () => VALID_WEBP)
  const session = {
    api: { resolveOutputThumbnails, getOutputThumbnail },
    user: { type: 'user', id: 'u1', name: 'Alice' },
    userChanged: () => {},
    reconnecting: false,
  } as unknown as ApiSession

  const owned = makeOutput({ workspaceId: 'ws1', workpieceId: 1, thumbnail: { digest: 'd1' } })
  const missing = makeOutput({ workspaceId: 'ws1', workpieceId: 2 })
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[owned, missing]} enabled={false} /></ApiContext>))
  await new Promise(resolve => setTimeout(resolve, 60))

  expect(resolveOutputThumbnails).not.toHaveBeenCalled()
  expect(getOutputThumbnail).not.toHaveBeenCalled()
})

it('uses fast-path fetch for owned fresh cards, resolves shared cards, switches dark variant only when hasDark, and purges memory on account switch', async () => {
  const resolveOutputThumbnails = vi.fn<(targets: OutputThumbnailTarget[]) => Promise<OutputThumbnailStatus[]>>(async (targets) =>
    targets.map(t => (t.workspaceId === 'ws-shared'
      ? { workspaceId: t.workspaceId, workpieceId: t.workpieceId, thumbnail: { digest: 'shared-d1', hasDark: true } }
      : { workspaceId: t.workspaceId, workpieceId: t.workpieceId })))
  const getOutputThumbnail = vi.fn<(workspaceId: string, workpieceId: number, digest: string, dark?: boolean) => Promise<Uint8Array | null>>(async () => VALID_WEBP)

  const makeSession = (id: string) => ({
    api: { resolveOutputThumbnails, getOutputThumbnail },
    user: { type: 'user', id, name: id },
    userChanged: () => {},
    reconnecting: false,
  }) as unknown as ApiSession

  const ownedFresh = makeOutput({ workspaceId: 'ws-owned', workpieceId: 1, thumbnail: { digest: 'owned-d1' } })
  const shared = makeOutput({
    workspaceId: 'ws-shared',
    workpieceId: 2,
    owner: { type: 'user', id: 'bob', name: 'Bob' },
    role: 'use',
  })

  await act(async () => root.render(
    <ApiContext value={makeSession('alice')}><Harness outputs={[ownedFresh, shared]} enabled /></ApiContext>,
  ))

  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledWith('ws-owned', 1, 'owned-d1', false)
    expect(resolveOutputThumbnails).toHaveBeenCalledWith([{ workspaceId: 'ws-shared', workpieceId: 2 }])
    expect(getOutputThumbnail).toHaveBeenCalledWith('ws-shared', 2, 'shared-d1', false)
    expect(container.querySelectorAll('img')).toHaveLength(2)
  })
  // Owned fresh card did NOT call resolveOutputThumbnails (zero Overseer wakes).
  expect(resolveOutputThumbnails).toHaveBeenCalledTimes(1)

  // Flip document theme to dark: shared card (hasDark: true) fetches dark variant, owned card
  // (no hasDark) reuses light without an extra RPC.
  getOutputThumbnail.mockClear()
  await act(async () => {
    document.documentElement.setAttribute('data-mode', 'dark')
  })
  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledWith('ws-shared', 2, 'shared-d1', true)
  })
  expect(getOutputThumbnail).not.toHaveBeenCalledWith('ws-owned', 1, 'owned-d1', true)

  // Switching account clears the in-memory cache so the previous user's bytes are never reused.
  getOutputThumbnail.mockClear()
  resolveOutputThumbnails.mockClear()
  await act(async () => root.render(
    <ApiContext value={makeSession('charlie')}><Harness outputs={[ownedFresh]} enabled /></ApiContext>,
  ))
  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledWith('ws-owned', 1, 'owned-d1', false)
  })
})

it('resolves a stale owned card once across unrelated outputs updates and stops polling when switching to List mode', async () => {
  const resolveOutputThumbnails = vi.fn<(targets: OutputThumbnailTarget[]) => Promise<OutputThumbnailStatus[]>>(async (targets) =>
    targets.map(t => ({ workspaceId: t.workspaceId, workpieceId: t.workpieceId, pending: true, retryAfterMs: 2_000 })))
  const getOutputThumbnail = vi.fn<(workspaceId: string, workpieceId: number, digest: string, dark?: boolean) => Promise<Uint8Array | null>>(async () => VALID_WEBP)
  const session = {
    api: { resolveOutputThumbnails, getOutputThumbnail },
    user: { type: 'user', id: 'u1', name: 'Alice' },
    userChanged: () => {},
    reconnecting: false,
  } as unknown as ApiSession

  const staleA = makeOutput({ workspaceId: 'ws1', workpieceId: 1, thumbnail: { digest: 'd1' }, thumbnailStale: true })
  const freshB = makeOutput({ workspaceId: 'ws2', workpieceId: 2, thumbnail: { digest: 'd2' } })
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[staleA, freshB]} enabled /></ApiContext>))
  await vi.waitFor(() => {
    expect(resolveOutputThumbnails).toHaveBeenCalledTimes(1)
  })

  // Unrelated update to another output creates a new outputs array; stale card MUST NOT re-resolve.
  const freshB2 = makeOutput({ workspaceId: 'ws2', workpieceId: 2, title: 'Renamed', thumbnail: { digest: 'd2' } })
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[staleA, freshB2]} enabled /></ApiContext>))
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(resolveOutputThumbnails).toHaveBeenCalledTimes(1)

  // Toggling to List mode (`enabled={false}`) cancels pending work and clears queued fetches.
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[staleA, freshB2]} enabled={false} /></ApiContext>))
  expect(container.querySelectorAll('img')).toHaveLength(0)
})

it('falls back to the format sketch in TemplatePreview when an image fails to load', async () => {
  await act(async () => root.render(<TemplatePreview icon="fileText" src="data:image/webp;base64,INVALID" mat />))
  await vi.waitFor(() => {
    expect(container.querySelector('img')).toBeNull()
  })
})

it('discards an in-flight shared byte read after output removal and re-addition without reusing the old epoch', async () => {
  const firstRead = Promise.withResolvers<Uint8Array | null>()
  let call = 0
  const resolveOutputThumbnails = vi.fn<(targets: OutputThumbnailTarget[]) => Promise<OutputThumbnailStatus[]>>(async (targets) =>
    targets.map(t => ({ workspaceId: t.workspaceId, workpieceId: t.workpieceId, thumbnail: { digest: 'shared-d1' } })))
  const getOutputThumbnail = vi.fn<(workspaceId: string, workpieceId: number, digest: string, dark?: boolean) => Promise<Uint8Array | null>>(async () => {
    call += 1
    if (call === 1) return firstRead.promise
    return VALID_WEBP
  })
  const session = {
    api: { resolveOutputThumbnails, getOutputThumbnail },
    user: { type: 'user', id: 'u1', name: 'Alice' },
    userChanged: () => {},
    reconnecting: false,
  } as unknown as ApiSession

  const shared = makeOutput({
    workspaceId: 'ws-shared',
    workpieceId: 2,
    owner: { type: 'user', id: 'bob', name: 'Bob' },
  })
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[shared]} enabled /></ApiContext>))
  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledTimes(1)
  })

  // Remove the shared output from the feed, then let the stale read from epoch 1 resolve.
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[]} enabled /></ApiContext>))
  firstRead.resolve(VALID_WEBP)
  await new Promise(resolve => setTimeout(resolve, 40))

  // Re-adding the shared output must NOT reuse the stale bytes; it must issue a fresh getOutputThumbnail call.
  await act(async () => root.render(<ApiContext value={session}><Harness outputs={[shared]} enabled /></ApiContext>))
  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledTimes(2)
    expect(container.querySelectorAll('img')).toHaveLength(1)
  })
  // Card remains mounted once bytes arrive (no remount refetch loop).
  await new Promise(resolve => setTimeout(resolve, 60))
  expect(getOutputThumbnail).toHaveBeenCalledTimes(2)

  // Keyed remount of the inner grid while keeping useLibraryThumbnails mounted (matching
  // LibraryPane + LibraryView sort/tab changes) keeps ref callbacks stable and performs one fetch.
  await act(async () => root.render(
    <ApiContext value={session}>
      <Harness outputs={[shared]} enabled gridKey="remounted-grid" />
    </ApiContext>,
  ))
  await vi.waitFor(() => {
    expect(getOutputThumbnail).toHaveBeenCalledTimes(3)
    expect(container.querySelectorAll('img')).toHaveLength(1)
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  expect(getOutputThumbnail).toHaveBeenCalledTimes(3)
})
