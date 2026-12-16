import { describe, expect, it } from 'vitest'
import { DraftUploads, type UploadBlob } from './DraftUploads'

type Call = {
  workspaceId: string
  byteLength: number
  reader: ReadableStreamDefaultReader<Uint8Array>
  stored: (oid: string) => void
  refused: (error: Error) => void
}

// A workspace that takes a file only as far as the test reads it, and says it has it when told to.
const workspaces = () => {
  const calls: Call[] = []
  const upload: UploadBlob = (workspaceId, { stream, byteLength }) =>
    new Promise((stored, refused) => {
      calls.push({ workspaceId, byteLength, reader: stream.getReader(), stored, refused })
    })
  return { calls, uploads: new DraftUploads(upload) }
}

// The same, over workspaces that have no room for the files named in `full`, by the workspace now uploaded into.
const crowded = (full: Record<string, string[]>) => {
  const calls: Call[] = []
  let into: string | undefined
  const upload: UploadBlob = (workspaceId, { stream, byteLength }) =>
    new Promise((stored, refused) => {
      calls.push({ workspaceId, byteLength, reader: stream.getReader(), stored, refused })
    })
  const uploads = new DraftUploads(upload, (asked) => (into !== undefined && full[into]?.includes(asked.name) ? `There isn’t room for ${asked.name}.` : undefined))
  return { calls, uploads, enter: (workspaceId: string) => { into = workspaceId; uploads.into(workspaceId) } }
}

// Whatever was started has been asked of the workspace, and whatever it answered has been heard.
const settled = () => new Promise<void>((resolve) => setTimeout(resolve))

const file = (name: string, bytes = 3, type = 'text/plain') => new File([new Uint8Array(bytes)], name, { type })
// A file that says it is `size` bytes, without a test holding that many.
const sized = (name: string, size: number) => Object.defineProperty(file(name), 'size', { value: size })

describe('DraftUploads', () => {
  it('uploads a file as it is added, says how far it has got, and gives the message what it is there', async () => {
    const { calls, uploads } = workspaces()
    const heard: string[] = []
    uploads.subscribe(() => heard.push([...uploads.getSnapshot().values()].map((state) => (state.status === 'uploading' ? `${state.sent}` : state.status)).join()))
    const report = file('report.pdf', 200_000, 'application/pdf')
    uploads.into('w')
    uploads.add([report])
    expect(uploads.getSnapshot().get(report)).toEqual({ status: 'uploading', sent: 0 })
    await settled()
    expect(calls).toMatchObject([{ workspaceId: 'w', byteLength: 200_000 }])
    // Nothing is counted that the workspace has not taken.
    const first = await calls[0].reader.read()
    expect(uploads.getSnapshot().get(report)).toEqual({ status: 'uploading', sent: first.value!.byteLength })
    let taken = first.value!.byteLength
    for (let next = await calls[0].reader.read(); !next.done; next = await calls[0].reader.read()) taken += next.value.byteLength
    expect(taken).toBe(200_000)
    // All of it handed over is not yet there: the workspace says when it is.
    expect(uploads.getSnapshot().get(report)).toEqual({ status: 'uploading', sent: 200_000 })
    expect(uploads.attachable([report])).toEqual([report])
    calls[0].stored('oid-1')
    await settled()
    expect(uploads.getSnapshot().get(report)).toEqual({ status: 'uploaded' })
    expect(uploads.attachable([report])).toEqual([{ oid: 'oid-1', mimeType: 'application/pdf', name: 'report.pdf' }])
    expect(heard.at(-1)).toBe('uploaded')
  })

  it('tells its listeners by the hundredth, not for each piece of a large file', async () => {
    const { calls, uploads } = workspaces()
    let told = 0
    uploads.subscribe(() => (told += 1))
    const large = file('large.bin', 20_000_000)
    uploads.into('w')
    uploads.add([large])
    await settled()
    let pieces = 0
    for (let next = await calls[0].reader.read(); !next.done; next = await calls[0].reader.read()) pieces += 1
    expect(pieces).toBeGreaterThan(100)
    expect(told).toBeLessThanOrEqual(102)
  })

  it('has a file wait until there is a workspace, and starts it over in another', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    uploads.add([notes])
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'waiting' })
    await settled()
    expect(calls).toHaveLength(0)
    uploads.into('made')
    await settled()
    calls[0].stored('oid-in-made')
    await settled()
    expect(uploads.attachable([notes])).toEqual([{ oid: 'oid-in-made', mimeType: 'text/plain', name: 'notes.txt' }])
    // A blob is only in the workspace it was uploaded into.
    uploads.into('chosen')
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploading', sent: 0 })
    expect(uploads.attachable([notes])).toEqual([notes])
    await settled()
    expect(calls.map(({ workspaceId }) => workspaceId)).toEqual(['made', 'chosen'])
    calls[1].stored('oid-in-chosen')
    await settled()
    expect(uploads.attachable([notes])).toEqual([{ oid: 'oid-in-chosen', mimeType: 'text/plain', name: 'notes.txt' }])
    // No workspace again: it waits, as what it is in the other is not what a new one has.
    uploads.into(undefined)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'waiting' })
    expect(uploads.attachable([notes])).toEqual([notes])
  })

  it('calls off a file that is taken off, and hears no more of it', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    const other = file('other.txt')
    uploads.into('w')
    uploads.add([notes, other])
    await settled()
    uploads.remove([notes])
    expect([...uploads.getSnapshot().keys()]).toEqual([other])
    // The workspace's read of it fails, so it stores nothing.
    await expect(calls[0].reader.read()).rejects.toThrow('aborted')
    calls[0].stored('late')
    await settled()
    expect(uploads.getSnapshot().has(notes)).toBe(false)
    expect(uploads.getSnapshot().get(other)).toEqual({ status: 'uploading', sent: 0 })
  })

  it('says why a file did not get there, and tries it again when asked', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    uploads.into('w')
    uploads.add([notes])
    await settled()
    calls[0].refused(new Error('The workspace is over its storage quota.'))
    await settled()
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'failed', message: 'Couldn’t upload notes.txt: The workspace is over its storage quota.' })
    expect(uploads.attachable([notes])).toEqual([notes])
    uploads.retry(notes)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploading', sent: 0 })
    await settled()
    calls[1].stored('oid-2')
    await settled()
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploaded' })
    // One that is there is not tried again.
    uploads.retry(notes)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploaded' })
  })

  it('counts an uploader that throws as one that failed', async () => {
    const uploads = new DraftUploads(() => {
      throw new Error('No connection')
    })
    const notes = file('')
    uploads.into('w')
    uploads.add([notes])
    await settled()
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'failed', message: 'Couldn’t upload the file: No connection' })
  })

  it('uploads nothing a message could not carry, and what was one too many once another is taken off', async () => {
    const { calls, uploads } = workspaces()
    const five = Array.from({ length: 5 }, (_, index) => file(`${index}.txt`))
    const sixth = file('sixth.txt')
    const huge = sized('huge.bin', 100 * 1024 * 1024 + 1)
    uploads.into('w')
    uploads.add([huge, ...five, sixth])
    await settled()
    expect(calls).toHaveLength(5)
    expect(uploads.getSnapshot().get(huge)).toEqual({ status: 'failed', message: 'huge.bin is larger than 100 MB, the most a file can be.', final: true })
    expect(uploads.getSnapshot().get(sixth)).toEqual({ status: 'failed', message: 'A message can carry up to 5 files.', final: true })
    // Trying again would change neither.
    uploads.retry(huge)
    uploads.retry(sixth)
    await settled()
    expect(calls).toHaveLength(5)
    uploads.remove([five[0]])
    expect(uploads.getSnapshot().get(sixth)).toEqual({ status: 'uploading', sent: 0 })
    expect(uploads.getSnapshot().get(huge)).toMatchObject({ status: 'failed', final: true })
    await settled()
    expect(calls).toHaveLength(6)
  })

  it('sends nothing while there is no connection, and starts what waited once there is', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    const later = file('later.txt')
    const done = file('done.txt')
    uploads.into('w')
    uploads.add([done, notes])
    await settled()
    calls[0].stored('oid-done')
    await settled()
    uploads.hold(true)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'waiting' })
    await expect(calls[1].reader.read()).rejects.toThrow('aborted')
    uploads.add([later])
    await settled()
    expect(calls).toHaveLength(2)
    // What is there already is still there.
    expect(uploads.getSnapshot().get(done)).toEqual({ status: 'uploaded' })
    uploads.hold(false)
    await settled()
    expect(calls).toHaveLength(4)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploading', sent: 0 })
    expect(uploads.getSnapshot().get(later)).toEqual({ status: 'uploading', sent: 0 })
  })

  it('fails the files that wait when the workspace could not be made, until they are tried again', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    uploads.add([notes])
    uploads.refuse(new Error('You have too many workspaces.'))
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'failed', message: 'Couldn’t upload notes.txt: You have too many workspaces.' })
    uploads.retry(notes)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'waiting' })
    uploads.into('w')
    await settled()
    expect(calls).toHaveLength(1)
  })

  it('leaves a file it has as it is when it is added again, as when its draft is shown again', async () => {
    const { calls, uploads } = workspaces()
    const notes = file('notes.txt')
    uploads.into('w')
    uploads.add([notes])
    await settled()
    calls[0].stored('oid-1')
    await settled()
    uploads.add([notes])
    await settled()
    expect(calls).toHaveLength(1)
    expect(uploads.getSnapshot().get(notes)).toEqual({ status: 'uploaded' })
  })

  it('does not send a file the workspace has no room for, says why, and will not try it again', async () => {
    const { calls, uploads, enter } = crowded({ w: ['scan.pdf'] })
    const scan = file('scan.pdf')
    const note = file('note.txt')
    enter('w')
    uploads.add([scan, note])
    await settled()
    // Only the one there is room for was asked of the workspace.
    expect(calls).toMatchObject([{ workspaceId: 'w' }])
    expect(uploads.getSnapshot().get(scan)).toEqual({ status: 'failed', message: 'There isn’t room for scan.pdf.', final: true })
    expect(uploads.getSnapshot().get(note)).toMatchObject({ status: 'uploading' })
    uploads.retry(scan)
    await settled()
    expect(calls).toHaveLength(1)
    // It does not count against how many a message carries.
    uploads.add(['a', 'b', 'c', 'd'].map((name) => file(name)))
    expect([...uploads.getSnapshot().values()].filter(({ status }) => status === 'uploading')).toHaveLength(5)
  })

  it('asks again whether there is room when the files go into another workspace', async () => {
    const { calls, uploads, enter } = crowded({ full: ['scan.pdf'] })
    const scan = file('scan.pdf')
    enter('full')
    uploads.add([scan])
    await settled()
    expect(calls).toHaveLength(0)
    expect(uploads.getSnapshot().get(scan)).toMatchObject({ status: 'failed', final: true })
    enter('roomy')
    await settled()
    expect(calls).toMatchObject([{ workspaceId: 'roomy' }])
    expect(uploads.getSnapshot().get(scan)).toMatchObject({ status: 'uploading' })
    // And is turned away again where there is none.
    enter('full')
    await settled()
    expect(uploads.getSnapshot().get(scan)).toMatchObject({ status: 'failed', final: true })
    expect(calls).toHaveLength(1)
  })

  it('carries no more than a message takes into a workspace that has room for one the last had not', async () => {
    const { calls, uploads, enter } = crowded({ full: ['scan.pdf'] })
    const scan = file('scan.pdf')
    const rest = ['a', 'b', 'c', 'd', 'e'].map((name) => file(name))
    enter('full')
    // One there is no room for does not count, so five more are taken.
    uploads.add([scan, ...rest])
    await settled()
    expect(calls).toHaveLength(5)
    enter('roomy')
    await settled()
    // In the draft's order: the first five go up, and the sixth is one too many.
    const states = [scan, ...rest].map((each) => uploads.getSnapshot().get(each))
    expect(states.slice(0, 5).map((state) => state?.status)).toEqual(['uploading', 'uploading', 'uploading', 'uploading', 'uploading'])
    expect(states[5]).toEqual({ status: 'failed', message: 'A message can carry up to 5 files.', final: true })
    expect(calls.filter(({ workspaceId }) => workspaceId === 'roomy')).toHaveLength(5)
    // Taking one off makes room for it.
    uploads.remove([scan])
    await settled()
    expect(uploads.getSnapshot().get(rest[4])).toMatchObject({ status: 'uploading' })
  })

  it('calls off everything when the draft’s page goes', async () => {
    const { calls, uploads } = workspaces()
    uploads.into('w')
    uploads.add([file('a.txt'), file('b.txt')])
    await settled()
    uploads.stop()
    expect(uploads.getSnapshot().size).toBe(0)
    await expect(calls[0].reader.read()).rejects.toThrow('aborted')
    await expect(calls[1].reader.read()).rejects.toThrow('aborted')
  })
})
