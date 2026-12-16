import { describe, expect, it, vi } from 'vitest'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { assertAttachable, uploadAttachments } from './uploadAttachments'

const MB = 1024 * 1024

// A file that says it is `size` bytes, without a test holding that many.
const sized = (name: string, size: number) => Object.defineProperty(new File(['x'], name), 'size', { value: size })

describe('uploadAttachments', () => {
  it('streams each file up rather than reading it whole', async () => {
    const received: { byteLength: number; bytes: number[] }[] = []
    const uploadBlob = vi.fn<Overseer['uploadBlob']>(async (content) => {
      if (content instanceof Uint8Array) throw new Error('Read whole before uploading')
      received.push({ byteLength: content.byteLength, bytes: [...new Uint8Array(await new Response(content.stream).arrayBuffer())] })
      return `oid-${received.length}`
    })
    const pdf = new File([new Uint8Array(6 * MB)], 'report.pdf', { type: 'application/pdf' })

    expect(await uploadAttachments({ uploadBlob }, [pdf])).toEqual([{ oid: 'oid-1', mimeType: 'application/pdf', name: 'report.pdf' }])
    expect(received).toHaveLength(1)
    expect(received[0].byteLength).toBe(6 * MB)
    expect(received[0].bytes).toHaveLength(6 * MB)
  })

  it('gives a file that was uploaded already as it is, and uploads the rest', async () => {
    const uploadBlob = vi.fn<Overseer['uploadBlob']>(async () => 'oid-new')
    const uploaded = { oid: 'oid-before', mimeType: 'image/png', name: 'chart.png' }

    expect(await uploadAttachments({ uploadBlob }, [uploaded, new File(['notes'], 'notes.txt', { type: 'text/plain' })])).toEqual([
      uploaded,
      { oid: 'oid-new', mimeType: 'text/plain', name: 'notes.txt' },
    ])
    expect(uploadBlob).toHaveBeenCalledOnce()
    // As many as a message carries, however they got there.
    expect(() => assertAttachable(Array.from({ length: 6 }, () => uploaded))).toThrow('A message can carry up to 5 files.')
  })

  it('takes what the workspace takes: no total across the files, up to 100 MB each', () => {
    expect(() => assertAttachable([sized('report.pdf', 6 * MB)])).not.toThrow()
    expect(() => assertAttachable([sized('a.txt', 3 * MB), sized('b.txt', 3 * MB)])).not.toThrow()
    expect(() => assertAttachable(Array.from({ length: 5 }, (_, index) => sized(`${index}.bin`, 100 * MB)))).not.toThrow()
    expect(() => assertAttachable([sized('huge.bin', 100 * MB + 1)])).toThrow('huge.bin is larger than 100 MB, the most a file can be.')
    expect(() => assertAttachable(Array.from({ length: 6 }, (_, index) => sized(`${index}.txt`, 1)))).toThrow('A message can carry up to 5 files.')
  })
})
