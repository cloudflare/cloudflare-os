import { describe, expect, it, vi } from 'vitest'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { messageFiles } from './messageFiles'

const OID = 'a'.repeat(40)
const bytesOf = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())

describe('a view’s read of its reply’s files', () => {
  it('reads the blob the reply pinned at that address, with the bytes as they are', async () => {
    const bytes = Uint8Array.of(0, 255, 17)
    const readBlob = vi.fn<Overseer['readBlob']>(async () => new Blob([bytes]).stream())
    const files = messageFiles({ 'worktree://REPO/my%20data.json': OID }, () => ({ readBlob }))

    const file = await files.read('worktree://REPO/my%20data.json')
    expect(file.oid).toBe(OID)
    expect(await bytesOf(file.stream)).toEqual(bytes)
    expect(readBlob).toHaveBeenCalledExactlyOnceWith(OID)
  })

  it.each([
    'worktree://REPO/other.json',
    'worktree://REPO/missing.json',
    'worktree:REPO/data.json',
    `git-blob:${OID}`,
    'https://example.com/data.json',
    'file:///secret',
    'toString',
  ])('refuses %s, which the reply did not pin, naming it', async (source) => {
    const readBlob = vi.fn<Overseer['readBlob']>()
    // One the reply could not pin is recorded as null, so that it is not read as it is now.
    const files = messageFiles({ 'worktree://REPO/missing.json': null, 'https://example.com/data.json': OID }, () => ({ readBlob }))

    await expect(files.read(source)).rejects.toThrow(`File unavailable: ${source}`)
    expect(readBlob).not.toHaveBeenCalled()
  })

  it('says the workspace cannot be reached while it cannot, and reads once it can', async () => {
    const readBlob = vi.fn<Overseer['readBlob']>(async () => new Blob(['{}']).stream())
    let reachable = false
    const files = messageFiles({ 'worktree://REPO/data.json': OID }, () => (reachable ? { readBlob } : undefined))

    await expect(files.read('worktree://REPO/data.json')).rejects.toThrow('can’t be reached')
    reachable = true
    expect((await files.read('worktree://REPO/data.json')).oid).toBe(OID)
  })
})
