import { describe, expect, it } from 'vitest'
import { attachmentsLabel, holdsDraft, uploadProblem, type AttachmentUpload, type ComposerAttachment } from './useComposerAttachments'

const attachment = (name: string, upload?: AttachmentUpload): ComposerAttachment => ({ id: name, file: new File(['x'], name), upload })

describe('a draft’s files as they are uploaded', () => {
  const there = attachment('there.txt', { status: 'uploaded' })
  const going = attachment('going.txt', { status: 'uploading', sent: 1 })
  const waiting = attachment('waiting.txt', { status: 'waiting' })
  const failed = attachment('failed.txt', { status: 'failed', message: 'Couldn’t upload failed.txt: The connection was lost.' })
  const large = attachment('large.bin', { status: 'failed', message: 'large.bin is larger than 100 MB, the most a file can be.', final: true })

  it('hold the draft until each is there', () => {
    expect([there, going, waiting, failed, large].map(holdsDraft)).toEqual([false, true, true, true, true])
    // Not uploaded as they are added: whoever sends the message uploads them.
    expect(holdsDraft(attachment('local.txt'))).toBe(false)
  })

  it('say why the draft is held, where one did not get there', () => {
    expect(uploadProblem([there, going, failed, large])).toBe('Couldn’t upload failed.txt: The connection was lost.')
    expect(uploadProblem([large])).toBe('large.bin is larger than 100 MB, the most a file can be.')
    expect(uploadProblem([there, going, waiting])).toBeUndefined()
  })

  it('are said to whoever cannot see them, with how many are not there yet', () => {
    expect(attachmentsLabel([])).toBeUndefined()
    expect(attachmentsLabel([attachment('local.txt')])).toBe('1 file attached')
    expect(attachmentsLabel([there, there])).toBe('2 files attached')
    expect(attachmentsLabel([there, going, waiting])).toBe('3 files attached, 2 still uploading')
    expect(attachmentsLabel([there, going, failed, large])).toBe('4 files attached, 1 still uploading, 2 could not be uploaded')
  })
})
