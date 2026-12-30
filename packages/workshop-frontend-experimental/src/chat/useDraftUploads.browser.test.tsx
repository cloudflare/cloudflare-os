/* eslint-disable react/react-in-jsx-scope */
// A draft's uploads as its page holds them: over the workspace as the app opens it, with the
// workspace made for the first file where there is none, and nothing sent over a lost connection.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { useDraftUploads, type DraftUploading } from './useDraftUploads'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

type Upload = { workspaceId: string; stream: ReadableStream<Uint8Array>; stored: (oid: string) => void; disposed: boolean }

// A backend whose workspaces store a file when the test says so, and say when they are let go of.
const backend = () => {
  const uploads: Upload[] = []
  const api = {
    openWorkspace: (workspaceId: string) => {
      let upload: Upload | undefined
      return {
        uploadBlob: ({ stream }: { stream: ReadableStream<Uint8Array> }) => new Promise<string>((stored) => {
          upload = { workspaceId, stream, stored, disposed: false }
          uploads.push(upload)
        }),
        [Symbol.dispose]: () => {
          if (upload) upload.disposed = true
        },
      }
    },
  }
  return { api, uploads }
}

type Where = { workspaceId?: string; ensureWorkspace?: () => Promise<void> }

// What the hook gives, said each time it is drawn.
const Probe = ({ workspaceId, ensureWorkspace, onUploads }: Where & { onUploads: (uploads: DraftUploading | undefined) => void }) => {
  onUploads(useDraftUploads(workspaceId, ensureWorkspace))
  return null
}

let latest: DraftUploading | undefined
const render = (api: object, where: Where, reconnecting = false) =>
  act(async () => root.render(
    <ApiContext value={{ api, user: { type: 'user', id: 'u1', name: 'U' }, userChanged: () => {}, reconnecting } as unknown as ApiSession}>
      <Probe {...where} onUploads={(uploads) => (latest = uploads)} />
    </ApiContext>,
  ))

const file = (name: string) => new File(['notes'], name, { type: 'text/plain' })
const stateOf = (uploaded: File) => latest!.composer.of.get(uploaded)

it('uploads a chat’s file into its workspace as it is added, and lets go of the workspace once it is there', async () => {
  const { api, uploads } = backend()
  await render(api, { workspaceId: 'w' })
  const notes = file('notes.txt')
  await act(async () => latest!.composer.onAdd([notes]))
  expect(uploads).toMatchObject([{ workspaceId: 'w', disposed: false }])
  expect(stateOf(notes)).toEqual({ status: 'uploading', sent: 0 })
  await act(async () => uploads[0].stored('oid-1'))
  expect(stateOf(notes)).toEqual({ status: 'uploaded' })
  expect(uploads[0].disposed).toBe(true)
  expect(latest!.attachable([notes])).toEqual([{ oid: 'oid-1', mimeType: 'text/plain', name: 'notes.txt' }])
  // Gone with its message.
  await act(async () => latest!.composer.onRemove([notes]))
  expect(latest!.composer.of.size).toBe(0)
})

it('has the workspace made for the first file of a chat that has none yet, and uploads into it', async () => {
  const { api, uploads } = backend()
  const ensureWorkspace = vi.fn<() => Promise<void>>(async () => {})
  await render(api, { ensureWorkspace })
  expect(ensureWorkspace).not.toHaveBeenCalled()
  const notes = file('notes.txt')
  await act(async () => latest!.composer.onAdd([notes]))
  expect(ensureWorkspace).toHaveBeenCalledOnce()
  expect(stateOf(notes)).toEqual({ status: 'waiting' })
  expect(uploads).toHaveLength(0)
  // It is made, which the page then says.
  await render(api, { workspaceId: 'made', ensureWorkspace })
  expect(uploads).toMatchObject([{ workspaceId: 'made' }])
  await act(async () => uploads[0].stored('oid-in-made'))
  // Another is chosen to start in: the file goes up again there.
  await render(api, { workspaceId: 'chosen', ensureWorkspace })
  expect(uploads.map(({ workspaceId }) => workspaceId)).toEqual(['made', 'chosen'])
  expect(latest!.attachable([notes])).toEqual([notes])
  await act(async () => uploads[1].stored('oid-in-chosen'))
  expect(latest!.attachable([notes])).toEqual([{ oid: 'oid-in-chosen', mimeType: 'text/plain', name: 'notes.txt' }])
  expect(ensureWorkspace).toHaveBeenCalledOnce()
})

it('says why a file did not go up where the workspace could not be made, and has it made again when it is tried again', async () => {
  const { api } = backend()
  const ensureWorkspace = vi.fn<() => Promise<void>>(async () => {
    throw new Error('You have too many workspaces.')
  })
  await render(api, { ensureWorkspace })
  const notes = file('notes.txt')
  await act(async () => latest!.composer.onAdd([notes]))
  expect(stateOf(notes)).toEqual({ status: 'failed', message: 'Couldn’t upload notes.txt: You have too many workspaces.' })
  await act(async () => latest!.composer.onRetry(notes))
  expect(ensureWorkspace).toHaveBeenCalledTimes(2)
})

it('sends nothing over a lost connection, and starts the files again on the one that takes its place', async () => {
  const first = backend()
  await render(first.api, { workspaceId: 'w' })
  const notes = file('notes.txt')
  await act(async () => latest!.composer.onAdd([notes]))
  expect(first.uploads).toHaveLength(1)
  // Lost: the upload is called off, and one added meanwhile waits too.
  await render(first.api, { workspaceId: 'w' }, true)
  expect(stateOf(notes)).toEqual({ status: 'waiting' })
  await expect(first.uploads[0].stream.getReader().read()).rejects.toThrow('aborted')
  const later = file('later.txt')
  await act(async () => latest!.composer.onAdd([later]))
  expect(first.uploads).toHaveLength(1)
  // Back, with a new API.
  const second = backend()
  await render(second.api, { workspaceId: 'w' })
  expect(second.uploads.map(({ workspaceId }) => workspaceId)).toEqual(['w', 'w'])
  expect(first.uploads).toHaveLength(1)
  expect(stateOf(later)).toEqual({ status: 'uploading', sent: 0 })
})

it('calls off what is on its way when the draft’s page goes', async () => {
  const { api, uploads } = backend()
  await render(api, { workspaceId: 'w' })
  await act(async () => latest!.composer.onAdd([file('notes.txt')]))
  await act(async () => root.unmount())
  await expect(uploads[0].stream.getReader().read()).rejects.toThrow('aborted')
  root = createRoot(container)
})

it('leaves the files to whoever sends the message where there is no workspace and no way to make one', async () => {
  const { api } = backend()
  await render(api, {})
  expect(latest).toBeUndefined()
})
