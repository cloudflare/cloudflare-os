import { useEffect, useRef, useState } from 'react'
import { Composer } from '@/blocks/Composer'
import type { ComposerCommand } from '@/blocks/composerCommand'
import { ComposerAttachmentTray } from '@/blocks/ComposerAttachmentTray'
import type { AttachmentUpload, ComposerAttachment, ComposerUploads } from '@/blocks/useComposerAttachments'
import { Section } from './Section'

const MB = 1024 * 1024

// A file that says it is `size` bytes, without the gallery holding that many.
const sized = (name: string, type: string, size: number) => Object.defineProperty(new File([], name, { type }), 'size', { value: size })

// One file in each state its upload can be in.
const STATES: ComposerAttachment[] = [
  { id: 'waiting', file: sized('Waiting to start.pdf', 'application/pdf', 4 * MB), upload: { status: 'waiting' } },
  { id: 'third', file: sized('A third of the way.csv', 'text/csv', 90 * MB), upload: { status: 'uploading', sent: 30 * MB } },
  { id: 'handed', file: sized('All handed over.md', 'text/markdown', 2 * MB), upload: { status: 'uploading', sent: 2 * MB } },
  { id: 'there', file: sized('There.tsx', '', MB), upload: { status: 'uploaded' } },
  { id: 'failed', file: sized('Quarterly results.xlsx', '', 8 * MB), upload: { status: 'failed', message: 'Couldn’t upload Quarterly results.xlsx: The connection was lost.' } },
  { id: 'large', file: sized('Too large.mov', 'video/quicktime', 101 * MB), upload: { status: 'failed', message: 'Too large.mov is larger than 100 MB, the most a file can be.', final: true } },
]

// How long a made-up upload takes, and how often it says how far it has got.
const TAKES_MS = 5000
const STEP_MS = 100

/**
 * Uploads to nowhere, for the gallery: each file goes up over a few seconds, and one with "fail"
 * in its name stops partway the first time it is tried.
 */
const useMadeUpUploads = (): ComposerUploads => {
  const [states, setStates] = useState<ReadonlyMap<File, AttachmentUpload>>(new Map())
  const timers = useRef(new Map<File, ReturnType<typeof setInterval>>())
  const tried = useRef(new WeakSet<File>())
  const stop = (file: File) => {
    clearInterval(timers.current.get(file))
    timers.current.delete(file)
  }
  const set = (file: File, state: AttachmentUpload | undefined) => setStates((current) => {
    const next = new Map(current)
    if (state) next.set(file, state)
    else next.delete(file)
    return next
  })
  const start = (file: File) => {
    const fails = /fail/i.test(file.name) && !tried.current.has(file)
    tried.current.add(file)
    let step = 0
    set(file, { status: 'uploading', sent: 0 })
    timers.current.set(file, setInterval(() => {
      step += 1
      const part = (step * STEP_MS) / TAKES_MS
      if (fails && part >= 0.4) {
        stop(file)
        return set(file, { status: 'failed', message: `Couldn’t upload ${file.name}: The connection was lost.` })
      }
      if (part < 1) return set(file, { status: 'uploading', sent: Math.floor(file.size * part) })
      stop(file)
      set(file, { status: 'uploaded' })
    }, STEP_MS))
  }
  useEffect(() => {
    const running = timers.current
    return () => running.forEach((timer) => clearInterval(timer))
  }, [])
  return {
    of: states,
    onAdd: (files) => files.forEach(start),
    onRemove: (files) => files.forEach((file) => {
      stop(file)
      set(file, undefined)
    }),
    onRetry: start,
  }
}

const COMMANDS: ComposerCommand[] = [
  { key: 'meeting-brief', name: 'meeting-brief', title: 'Meeting Brief', description: 'Before a meeting: who is in it, and what was said last time.', kind: 'skill', source: 'Team skills' },
]

/** What a draft is kept as between visits, and how its files go up as they are added. */
export const ComposerDraftPreview = () => {
  const uploads = useMadeUpUploads()
  const [sent, setSent] = useState('Add files to the second composer: each goes up over a few seconds, and one with “fail” in its name fails the first time.')
  return (
    <>
      <Section title="Composer (a draft kept on this device as it is written: write something, choose a skill from the + menu, paste a link, then reload the page, and it is back; sending it, or deleting it, keeps nothing. Files and connections are not kept)">
        <div className="w-full">
          <Composer draftKey="gallery/composer" commands={COMMANDS} onSend={() => true} />
        </div>
      </Section>
      <Section title="Attachments, as they are uploaded (waiting to start; a third of the way; all handed over, which the workspace has yet to say it has; there; one that failed, with the way to try it again; and one a message cannot carry, which is only taken off. Pointed at, one that failed says why)">
        <div className="w-full overflow-hidden rounded-[21px] bg-kumo-elevated ring-1 ring-kumo-line">
          <ComposerAttachmentTray attachments={STATES} onRemove={() => {}} onRetry={() => {}} />
        </div>
      </Section>
      <Section title="Composer (files upload as they are added: each tile says how far its file has got, taking one off calls it off, and the draft cannot go while one is on its way or did not get there, which the line over the draft says why)">
        <div className="flex w-full flex-col gap-3">
          <Composer
            uploads={uploads}
            onSend={(text, files) => {
              setSent(`Preview: sent ${files.length} ${files.length === 1 ? 'file' : 'files'}${text ? ` with “${text}”` : ''}, each uploaded already.`)
              return true
            }}
          />
          <p role="status" className="text-sm text-kumo-subtle">{sent}</p>
        </div>
      </Section>
    </>
  )
}
