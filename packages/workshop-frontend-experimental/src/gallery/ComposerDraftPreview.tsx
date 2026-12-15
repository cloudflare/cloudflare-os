import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@gadgets/ui'
import { Composer } from '@/blocks/Composer'
import type { ComposerCommand } from '@/blocks/composerCommand'
import { ComposerAttachmentTray } from '@/blocks/ComposerAttachmentTray'
import { ComposerDictationButton } from '@/blocks/ComposerDictationButton'
import { ComposerDictationLine } from '@/blocks/ComposerDictationLine'
import type { DraftFocus } from '@/blocks/composerDraft'
import { DICTATION_READY, type DictationState, type DictationStatus } from '@/blocks/dictation'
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

const MICROPHONES: { status: DictationStatus; disabled?: boolean; says: string }[] = [
  { status: 'idle', says: 'Ready' },
  { status: 'starting', says: 'Starting, or fetching a language pack' },
  { status: 'listening', says: 'Listening' },
  { status: 'finishing', says: 'Stopped, the browser finishing' },
  { status: 'idle', disabled: true, says: 'While a message is sent' },
]

// What dictation shows over the draft, in each of the ways it can.
const SAID: { says: string; state: DictationState }[] = [
  { says: 'Listening, nothing heard yet', state: { status: 'listening', final: '', interim: '' } },
  { says: 'Settled words, then the latest guess', state: { status: 'listening', final: 'Book a room for the offsite', interim: ' on Tuesday after' } },
  {
    says: 'More than three lines, which scroll with the last said in view',
    state: { status: 'listening', final: 'Book a room for the offsite on Tuesday afternoon, somewhere with a whiteboard and enough seats for twelve. Ask the team which hour suits them, and move the planning review if it is in the way. Then send round what was decided, with the room and the time,', interim: ' and a note about lunch' },
  },
  { says: 'Stopped by itself, with why, the settled words kept', state: { status: 'idle', final: 'Book a room for the offsite', interim: '', notice: { text: 'Voice typing was blocked. Check the microphone permission in your browser.', problem: true } } },
  { says: 'A language pack is in', state: { status: 'idle', final: '', interim: '', notice: { text: DICTATION_READY, problem: false } } },
]

const HEARD = 'Book a room for the offsite on Tuesday afternoon.'.split(' ')

/**
 * A recognizer that hears one made-up sentence, a word at a time, so that dictation can be tried
 * in any browser and nothing here is listened to. As a browser's own that works on the device.
 */
class MadeUpRecognition extends EventTarget {
  declare processLocally: boolean
  continuous = false
  interimResults = false
  lang = ''
  #heard = 0
  #timer: ReturnType<typeof setInterval> | undefined

  // Everything heard so far: a guess while it listens, and settled once it has stopped.
  #say(settled: boolean) {
    const words = HEARD.slice(0, this.#heard)
    const results = words.length === 0 ? [] : [{ isFinal: settled, 0: { transcript: words.join(' ') } }]
    this.dispatchEvent(Object.assign(new Event('result'), { resultIndex: 0, results }))
  }

  start() {
    setTimeout(() => this.dispatchEvent(new Event('start')), 300)
    this.#timer = setInterval(() => {
      if (this.#heard >= HEARD.length) return
      this.#heard += 1
      this.#say(false)
    }, 450)
  }

  stop() {
    clearInterval(this.#timer)
    setTimeout(() => {
      this.#say(true)
      this.dispatchEvent(new Event('end'))
    }, 600)
  }

  abort() {
    clearInterval(this.#timer)
  }
}
MadeUpRecognition.prototype.processLocally = false

type Speaking = Window & { SpeechRecognition?: unknown }

/** A composer that dictates with the made-up recognizer, which stands in for the browser's own while it is shown. */
const DictatingComposer = ({ onSend }: { onSend: (text: string) => void }) => {
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    const speaking = window as Speaking
    const own = speaking.SpeechRecognition
    speaking.SpeechRecognition = MadeUpRecognition
    setReady(true)
    return () => {
      speaking.SpeechRecognition = own
    }
  }, [])
  // Only once it is there, as a composer asks what the browser can do as it is first drawn.
  return ready ? <Composer onSend={(text) => (onSend(text), true)} /> : null
}

// What a gadget beside the composer could say its viewer is looking at.
const IN_VIEW: { says: string; focus?: Omit<DraftFocus, 'offer'> }[] = [
  { says: 'The gadget', focus: { gadgetId: 7, title: 'Budget' } },
  { says: 'A cell', focus: { gadgetId: 7, title: 'Budget', look: { icon: 'wallet', color: 'green' }, spot: { anchor: 'sheet/q3/cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331\nLast quarter: 1,872,004' } } },
  { says: 'Another cell', focus: { gadgetId: 7, title: 'Budget', look: { icon: 'wallet', color: 'green' }, spot: { anchor: 'sheet/q3/cell/C1', label: 'Q3 › cell C1', context: 'Headcount: 42' } } },
  { says: 'A long way in', focus: { gadgetId: 9, title: 'Quarterly platform review for the leadership offsite', look: { icon: 'document' }, spot: { anchor: 'section/4/p/2', label: 'Section 4 › Hiring plan for the fourth quarter › second paragraph' } } },
  { says: 'Nothing beside it' },
]

/**
 * A composer beside a made-up gadget: each button is the viewer going somewhere in it, which is a
 * new offer of what is in view, and a message sent turns down what was offered until the next.
 */
const ViewingComposer = () => {
  const [at, setAt] = useState({ view: 0, offer: 1 })
  const [spent, setSpent] = useState(0)
  const [sent, setSent] = useState('Send something: what is in view goes with it, unless its pill was taken off (Backspace at the start of the words).')
  const { focus } = IN_VIEW[at.view]!
  const viewing = useMemo(() => (focus && at.offer > spent ? { ...focus, offer: at.offer } : undefined), [focus, at.offer, spent])
  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        {IN_VIEW.map(({ says }, view) => (
          <Button key={says} variant={view === at.view ? 'primary' : 'secondary'} onClick={() => setAt(({ offer }) => ({ view, offer: offer + 1 }))}>{says}</Button>
        ))}
      </div>
      <Composer
        viewing={viewing}
        commands={COMMANDS}
        onSend={(text, _files, command, _connections, said) => {
          setSent(`Preview: sent “${text}”${command ? ` with ${command.title}, which goes alone` : said ? `, saying the viewer was looking at ${said.title}${said.spot ? ` › ${said.spot.label}` : ''}` : ', saying nothing of what was in view'}.`)
          if (!command) setSpent(at.offer)
          return true
        }}
      />
      <p role="status" className="text-sm text-kumo-subtle">{sent}</p>
    </div>
  )
}

/** What a draft is kept as between visits, how its files go up as they are added, and dictating into it. */
export const ComposerDraftPreview = () => {
  const uploads = useMadeUpUploads()
  const [sent, setSent] = useState('Add files to the second composer: each goes up over a few seconds, and one with “fail” in its name fails the first time.')
  const [dictated, setDictated] = useState('Press the microphone: a made-up recognizer hears a sentence, a word at a time.')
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
      <Section title="Composer (dictating: the microphone before the send button, only where the browser can keep what is said on the device. What is said waits in a line over the draft, the settled words then the latest guess, quieter; pressing the microphone again adds it after the draft’s words once the browser has finished, the tick adds it at once, the cross or Escape puts it away, and sending takes it with the draft. Here a made-up recognizer stands in for the browser’s)">
        <div className="flex w-full flex-col gap-3">
          <DictatingComposer onSend={(text) => setDictated(`Preview: sent “${text}”.`)} />
          <p role="status" className="text-sm text-kumo-subtle">{dictated}</p>
        </div>
      </Section>
      <Section title="Composer (what the viewer is looking at in a gadget beside it: a pill at the start of the draft, with what is at the spot in its card, which goes with the message so that “this” means something to the agent. It follows the viewer as they move about, each move a new offer; taken off, it stays off until the next; it goes with one message, with words that steer the agent too, and is not offered to the one after; it is no reason to send by itself, is not kept with the draft, and steps aside for a skill, which goes alone. The buttons are the viewer going somewhere in the gadget)">
        <ViewingComposer />
      </Section>
      <Section title="ComposerDictationButton (the microphone: ready; turning while the browser gets ready, fetches a language pack, or finishes; filled while it listens, with a ring going out from it unless motion is off; and off while a message is sent)">
        {MICROPHONES.map(({ status, disabled = false, says }) => (
          <div key={says} className="flex items-center gap-2 pe-4">
            <ComposerDictationButton status={status} disabled={disabled} onToggle={() => {}} onCancel={() => {}} className="size-(--composer-button) [&>svg]:size-[calc(var(--composer-button)*0.47)]" />
            <span className="text-sm text-kumo-subtle">{says}</span>
          </div>
        ))}
      </Section>
      <Section title="ComposerDictationLine (what was said, over the draft, with the ways to add it or put it away; and what dictation has to say for itself)">
        <div className="flex w-full flex-col gap-3">
          {SAID.map(({ says, state }, index) => (
            <div key={says} className="flex flex-col gap-1">
              <span className="text-sm text-kumo-subtle">{says}</span>
              <div className="overflow-hidden rounded-[21px] bg-kumo-elevated pb-2 ring-1 ring-kumo-line">
                <ComposerDictationLine id={`gallery-said-${index}`} shown state={state} disabled={false} onAdd={() => {}} onDiscard={() => {}} />
              </div>
            </div>
          ))}
        </div>
      </Section>
    </>
  )
}
