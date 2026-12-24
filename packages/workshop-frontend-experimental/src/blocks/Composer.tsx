import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { documentLength } from '@/billow'
import { BillowEditor, type BillowEditorHandle } from '@/billow/react'
import { ArrowUp02Icon, StopIcon } from '@/components/icons'
import { Button } from '@gadgets/ui'
import { useHandler } from '@/hooks/useHandler'
import { useLastingValue } from '@/hooks/useLastingValue'
import { useUnsentWork } from '@/hooks/unsentWork'
import { forgetKeptDraftIf, keptDraftIsOwn, keptDraftRevision, readKeptDraft, writeKeptDraft } from '@/prefs/keptDrafts'
import { byRecentUse, recordCommandUse } from '@/prefs/recentCommands'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { ComposerAddMenu, type ComposerAddActions } from './ComposerAddMenu'
import { ComposerAttachmentTray } from './ComposerAttachmentTray'
import type { ComposerCommand } from './composerCommand'
import { ComposerConnectionLines, type ComposerConnection } from './ComposerConnectionLines'
import { ComposerDictationButton } from './ComposerDictationButton'
import { ComposerDictationNotice } from './ComposerDictationNotice'
import { ComposerFocusLine } from './ComposerFocusLine'
import { ComposerWaveform } from './ComposerWaveform'
import {
  appendedText, dictatedText, draftAfterSent, draftAllowed, draftCommand, draftConnections, draftFormat, draftFromKept, draftIsEmpty, draftOf, draftPills,
  focusSpoken,
  draftWords, keptDraftOf, menuOpenerAt, pillLabel, withoutPill, withoutWordsAt, withLinkForWords, withPill, withPillForWords, wordsAround, type DraftChange,
  type DraftDocument, type DraftFocus, type DraftFormat, type DraftLinkPill, type DraftPill, type DraftRegistry, type NewDraftPill,
} from './composerDraft'
import { ComposerDraftCopy } from './ComposerDraftCopy'
import { createDraftRegistry } from './composerDraftRegistry'
import { ComposerNote } from './ComposerNote'
import { ComposerPillTooltip } from './ComposerPillTooltip'
import { ComposerProblem } from './ComposerProblem'
import { linkEndedAt, linksIn } from './draftLinks'
import { leadingCommand } from './slashCommands'
import { attachmentsLabel, holdsDraft, uploadProblem, useComposerAttachments, type ComposerUploads } from './useComposerAttachments'
import { useComposerAttachmentDrop } from './useComposerAttachmentDrop'
import type { DictationStatus } from './dictation'
import { useComposerDictation } from './useComposerDictation'
import '@/billow/styles.css'
import './Composer.css'

export type ComposerHandle = {
  /** Put the cursor in the message, e.g. once something outside has changed the draft. */
  focus: () => void
  /**
   * Adds a connection to the draft, as a pill at its start with its others: one chosen from the
   * add menu, once it is made; or, given `replacing`, for the first of those words in the
   * draft, which go, as a link made a connection is no longer written out. Where those words are
   * no longer there, as when the link was deleted while its connection was being made, it is not
   * added: the draft no longer asks for it. One the draft has by that key is changed where it is.
   * Returns whether the draft has it.
   */
  addConnection: (connection: ComposerConnection, replacing?: string) => boolean
  /** Adds `text` to the end of the draft, as its own paragraph, such as the logs a gadget wrote. */
  appendToDraft: (text: string) => void
}

/**
 * The links in a draft, for whoever can tell what they are and connect them: told of each as it
 * is pasted, or typed out and finished with a space or a new line, they give back a line for each
 * one they know, drawn over the draft while it waits on something, and add it to the draft as a
 * connection once it is made (`ComposerHandle.addConnection`), which takes its line away.
 */
export type ComposerLinks = {
  lines: readonly ComposerConnection[]
  onFound: (urls: string[]) => void
  /** The line with that key was taken off. */
  onRemove: (key: string) => void
  /** The links still written in the draft, once some of it was deleted: a line whose link is gone goes too. */
  onPresent: (urls: string[]) => void
  /** The draft went, with those of the lines that were made; the rest went as the links they are. */
  onSent: () => void
}

export type ComposerProps = {
  /**
   * Files are local draft attachments; uploading is the caller's responsibility, as they are
   * added (`uploads`) or as the message is sent. `focus` is what the draft says the viewer was
   * looking at (`viewing`), where its pill was left on, which a skill goes without. Resolves to
   * whether the message went: the draft is cleared only once it has, and is kept, unsendable,
   * while it is going.
   */
  onSend: (text: string, files: File[], command?: ComposerCommand, connections?: ComposerConnection[], focus?: DraftFocus) => boolean | Promise<boolean>
  /**
   * What the draft starts with, such as a message that did not go from a composer that has since
   * gone, with the connections it was given.
   */
  initialDraft?: {
    text: string
    files: readonly File[]
    command?: ComposerCommand
    connections?: readonly ComposerConnection[]
    /** The offer of what the viewer is looking at (`viewing`) that the draft had turned down, so that it is not given it again. */
    declinedOffer?: number
    /**
     * It is a message of this page's that did not go, which was kept as it was written (`draftKey`):
     * it is kept again only in place of this page's own keeping, not of a draft another tab has
     * kept under the same key since, which stays for that tab to have back.
     */
    unsent?: true
  }
  /**
   * Where the draft is kept on this device as it is written (`prefs/keptDrafts`), for a reload to
   * have it back: its words and links, the skill it goes with and the format it starts with. Its
   * files and connections are not kept. The draft opens with what was kept there, unless it is
   * given something to start with (`initialDraft`), which is then what is kept.
   */
  draftKey?: string
  /**
   * The skills and commands the draft can be sent with, offered in the add menu, which a `/` or
   * an `@` typed at the start of a word opens too: one chosen is a
   * pill at the start of the draft, in place of any it had. Whatever the draft says then is what
   * the command is given; files cannot go with it.
   */
  commands?: readonly ComposerCommand[]
  /** The skills are still being read, and none are known yet: the add menu's list of them says so. */
  commandsLoading?: boolean
  /**
   * The skills are about to be wanted: the composer was pointed at or written in, which is
   * before the + menu is opened or a slash typed, so that they are there by then and the menu
   * opens as it stays. For a composer whose commands are read only once someone is about to look
   * for them, as a new chat's, rather than for everyone who only sees it.
   */
  onCommandsWanted?: () => void
  /**
   * What the draft starts with, a format (a Document, a Spreadsheet, …) or a template: what it
   * asks for something as, a pill at the start of the draft, which can then be sent with no
   * words, as the format is something to say. Whoever sends the message keeps what it starts
   * with, and is told when the draft changes it: its pill deleted, or had back by undoing that.
   */
  format?: { value?: DraftFormat; onChange: (format: DraftFormat | undefined) => void }
  /**
   * What the viewer is looking at beside the draft, such as a gadget and the spot in it, offered
   * to its message so that "this" means something there: a line over the draft that says what
   * will be sent, and takes it off (`ComposerFocusLine`). Each offer
   * (`DraftFocus.offer`) goes once: one taken off stays off until another is made, and one sent
   * is not offered again. It follows what is offered as that changes, and goes when nothing is,
   * or while the draft goes with a skill. It is no reason to send by itself.
   */
  viewing?: DraftFocus
  /**
   * The draft's files on their way up, where whoever has the composer uploads each as it is
   * added rather than as the message is sent: its tile says how far it has got, taking it off
   * calls it off, and one that failed can be tried again. The draft cannot go while one is still
   * on its way or did not get there.
   */
  uploads?: ComposerUploads
  /** Why the last message did not go, shown over the composer until dismissed. */
  problem?: { message: string; onDismiss: () => void }
  /**
   * The agent is working and can be stopped. Meanwhile only words can be sent, to steer it.
   * Stopping drops what is `waiting` for it, which is put in the draft so it can still be sent.
   * `onStop` rejects when the agent could not be stopped, so it can be asked again; it is `false`
   * at once when it cannot be asked now, which leaves everything as it was.
   */
  stop?: { waiting: readonly string[]; onStop: () => Promise<void> | false }
  /** What the + menu offers besides uploading and the skills: connections, formats and templates. */
  addActions?: Pick<ComposerAddActions, 'offers'>
  /** What the draft's links are made, where someone can tell: connections, each a line of its own. */
  links?: ComposerLinks
  /**
   * Something small before the send button, such as a choice of model: the message makes room for
   * it as it is on its one line. Left out, or drawing nothing, it takes no room.
   */
  endSlot?: ReactNode
  /** Expand the add menu in place over its button. */
  addMenuInPlace?: boolean
  /** Put the cursor in the message once it is shown. */
  autoFocus?: boolean
  ref?: Ref<ComposerHandle>
}

// A button in the field: smaller than a Button, with an icon to match (`--composer-button`).
const COMPOSER_BUTTON = 'size-(--composer-button) [&>svg]:size-[calc(var(--composer-button)*0.47)]'

// What the draft says while dictation writes it and has written nothing yet, once it has taken a
// while (`DICTATING_SAID_AFTER`), so that what is over at once does not flash up: nothing while it
// listens, which the waveform along its foot says.
const DICTATING: Record<DictationStatus, string> = {
  idle: '',
  starting: 'Starting voice typing…',
  downloading: 'Downloading the language pack…',
  listening: '',
  finishing: 'Finishing…',
}
const DICTATING_SAID_AFTER = 700

// The draft's text, and the copies of it that measure it: 15px on desktop (matching chat messages)
// and 16px on a phone, which zooms in on a field with smaller text when it is focused. Its lines
// are 26px, tall enough for 24px inline pills with clear room between wrapped lines.
const DRAFT_TEXT = 'composer-draft text-[15px]/6.5 max-md:text-[16px]/6.5 wrap-anywhere whitespace-pre-wrap'
// As tall as its lines, up to the most it grows to before it scrolls inside the field.
const DRAFT_FIELD = `${DRAFT_TEXT} composer-field overflow-y-auto`

// Makes a change to the draft that was not typed in it: one thing to undo or, for what was not
// done in the draft at all, none. The cursor stays in the words where it was, or is at their end.
const apply = (field: BillowEditorHandle<DraftRegistry>, { draft, move }: DraftChange, history: 'record' | 'preserve' = 'record') => {
  const was = field.getSelection() ?? field.getLastSelection()
  field.replaceDocument(draft, { history, selection: was ? { anchor: move(was.anchor), focus: move(was.focus) } : 'end' })
}

// What tells one format from another, as far as the draft shows it.
const formatKey = (format: DraftFormat | undefined) => format && `${format.template ? 'template' : 'format'}:${format.icon}:${format.noun}`

// `base` with `said` appended as a single normalized trailing string node, for live dictation
// previews and keeping only the settled words on this device.
const withPreview = (base: DraftDocument, said: string): DraftDocument => {
  if (!said) return base
  const [added] = dictatedText(base, said).replacement
  if (!added) return base
  const last = base.at(-1)
  return typeof last === 'string' ? [...base.slice(0, -1), `${last}${added}`] : [...base, added]
}

/**
 * Starts inline, then lifts the growing message above the actions when it wraps. What the draft
 * holds besides its words (the skill it goes with, the format it starts with, its connections,
 * what its writer is looking at) is a pill each at its start, ahead of the words, which is
 * deleted as a character is.
 */
export const Composer = ({ onSend, initialDraft, draftKey, commands = [], commandsLoading, onCommandsWanted, format, viewing, uploads, problem, stop, addActions, endSlot, links, addMenuInPlace, autoFocus, ref }: ComposerProps) => {
  const editor = useRef<BillowEditorHandle<DraftRegistry>>(null)
  // The connections this draft was given, by their keys: one cut from it is had back as it was.
  const [given] = useState(() => new Map(initialDraft?.connections?.map((connection) => [connection.key, connection])))
  const findCommand = useHandler((key: string) => commands.find((command) => command.key === key))
  const [registry] = useState(() => createDraftRegistry({ command: findCommand, connection: (key) => given.get(key) }))
  // Names for the draft's pills, the editor's own included. Not `crypto.randomUUID()`, which a
  // page that is not served securely does not have.
  const [newId] = useState(() => {
    const draft = Math.random().toString(36).slice(2, 8)
    let made = 0
    return () => `pill-${draft}-${(made += 1)}`
  })
  const asPill = (pill: NewDraftPill) => ({ type: 'item', id: newId(), ...pill }) as DraftPill
  const [opensWith] = useState(() =>
    (initialDraft || draftKey === undefined ? undefined : draftFromKept(readKeptDraft(draftKey), newId, format?.value))
      ?? draftOf({ ...initialDraft, format: format?.value }, newId))
  // Which keeping of the draft is this composer's: the one it opened with, then the last it
  // made. One that kept nothing leaves the last as it was, which is then what may still be there.
  const [openedAt] = useState(() => (initialDraft || draftKey === undefined ? undefined : keptDraftRevision(draftKey)))
  const keptAt = useRef(openedAt)
  // What of the draft was last kept, as it is written out. A change that leaves that as it was,
  // as what the viewer is looking at coming or going does, keeps nothing again: writing the same
  // out once more would only be in place of what another tab has kept under the key since.
  const [openedAs] = useState(() => JSON.stringify(keptDraftOf(opensWith)))
  const lastKept = useRef(openedAs)
  const keep = (kept: DraftDocument, again = false) => {
    if (draftKey === undefined) return
    const next = keptDraftOf(kept)
    const written = JSON.stringify(next)
    if (!again && written === lastKept.current) return
    lastKept.current = written
    keptAt.current = writeKeptDraft(draftKey, next) ?? keptAt.current
  }
  // The draft as its editor has it, which says each change.
  const [draft, setDraft] = useState(opensWith)
  const words = draftWords(draft)
  const pills = draftPills(draft)
  const removalHint = useId()
  const focusHint = useId()
  // The skill or command the draft goes with, once chosen, the format it starts with, and the
  // connections it gives the chat.
  const command = draftCommand(draft)?.data
  const startsAs = draftFormat(draft)?.data
  const ready = draftConnections(draft)
  // The links that wait on something, each a line over the draft: one made is a pill in it.
  const waiting = links ? links.lines.filter(({ pending, problem: failed, ask, caution }) => pending || failed || ask || caution) : []
  // The draft has been sent and it is not known yet whether it went: it stays as it is meanwhile.
  const [sending, setSending] = useState(false)
  // Sent while a link in it was still connecting: it waits as one on its way does, and goes by
  // itself once the link is a connection or could not be made one.
  const [queued, setQueued] = useState(false)
  const [expanded, setExpanded] = useState(false)
  // Asked to stop and not yet stopped: steering would be refused, and asking again is no use.
  const [stopping, setStopping] = useState(false)
  if (stopping && !stop) setStopping(false)
  const { attachments, addFiles, removeAttachment, clearAttachments } = useComposerAttachments(initialDraft?.files, uploads)
  // A file still on its way up holds the draft, as one that did not get there does until it is taken off.
  const filesHeld = attachments.some(holdsDraft)
  // What is said is written in the draft as it is heard, and what is kept of it once it stops.
  const dictation = useComposerDictation({ disabled: sending, onWords: (said, requested) => keepDictated(said, requested) })
  const dictatedId = useId()
  // What a reload would lose: its words, said or written, its files and the connections made for it, or a message on its way.
  useUnsentWork(words !== '' || dictation.said !== '' || attachments.length > 0 || ready.length > 0 || sending)
  const addDraftFiles = (files: FileList | File[]) => {
    if (!sending) addFiles(files)
  }
  const { isActive: isFileDragActive, ...dropHandlers } = useComposerAttachmentDrop(addDraftFiles)
  const formRef = useRef<HTMLFormElement>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sizingRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  // The draft's field itself, for what gives the focus back to it, and whether it is being pressed.
  const fieldRef = useRef<HTMLElement>(null)
  const pressed = useRef(false)
  useLayoutEffect(() => {
    fieldRef.current = editor.current?.getElement() ?? null
    // What it was given to start with is kept as that, whatever was kept there.
    if (initialDraft && (!initialDraft.unsent || draftKey === undefined || keptDraftIsOwn(draftKey))) keep(opensWith, true)
    if (autoFocus) editor.current?.focus()
    // Only as it opens: where the focus is after that is the user's.
  }, [])
  // The message ends where the end slot begins, whatever width it is drawn at.
  const hasSlot = endSlot !== undefined
  useLayoutEffect(() => {
    const field = editorRef.current
    const slot = slotRef.current
    if (!field || !slot) return
    const place = () => {
      const { width } = slot.getBoundingClientRect()
      field.style.setProperty('--composer-slot', width > 0 ? `${Math.ceil(width) + 4}px` : '0px')
    }
    place()
    const watching = new ResizeObserver(place)
    watching.observe(slot)
    return () => {
      watching.disconnect()
      field.style.removeProperty('--composer-slot')
    }
  }, [hasSlot])
  // A command goes on its own, with words alone, once the agent has finished.
  const filesRefused = !!command && attachments.length > 0
  // A link still connecting holds the message, never its writer: sent meanwhile, it goes once the
  // link is made (`queued`). One that could not be, or that waits on the user, goes as it was written.
  const connecting = waiting.some(({ pending }) => pending)
  const connectionsRefused = !!command && ready.length > 0
  // Steering the agent takes words alone: whatever else the draft holds waits for it to finish.
  // What was said and still waits is words to send, which go in the draft as it is sent.
  const hasWords = !!words || dictation.said !== ''
  const canSteer = !!stop && !stopping && hasWords && attachments.length === 0 && ready.length === 0 && !command && !startsAs
  const sendable = !filesHeld && !filesRefused && !connectionsRefused &&
    (stop ? canSteer : !!command || hasWords || attachments.length > 0 || ready.length > 0 || startsAs !== undefined)
  const canSend = !sending && sendable
  const showSend = !stop || canSteer
  // Until anything is written, or given to send, the microphone is where Send would be, which has
  // nothing to send yet; once there is, the writer has chosen to type. It stays while it is under way,
  // so that it can be stopped, though what it hears is something to send.
  const nothingToSend = !words && !command && attachments.length === 0 && ready.length === 0 && startsAs === undefined
  const showMic = dictation.supported && (nothingToSend || dictation.active)
  const dictatingSays = useLastingValue(DICTATING[dictation.state.status], DICTATING_SAID_AFTER)
  // The one in Send's place is drawn coming in only once it has taken the other's, not as the composer opens.
  const [micWas, setMicWas] = useState(showMic)
  const [swapped, setSwapped] = useState(false)
  if (micWas !== showMic) {
    setMicWas(showMic)
    setSwapped(true)
  }
  // Why the draft cannot go as it is, where that is for what it holds rather than for want of words.
  const refusal = (() => {
    if (sending) return undefined
    const kind = command?.kind === 'skill' ? 'skill' : 'command'
    if (filesRefused || connectionsRefused) return `${filesRefused ? 'Files' : 'Connections'} can’t go with a ${kind}. Remove them, or the ${kind}.`
    if (command && stop) return `${command.title} can be used once the agent has finished.`
    if (startsAs && stop) return `${startsAs.template ? 'Blueprints' : 'Formats'} can be used once the agent has finished.`
    const notUploaded = uploadProblem(attachments)
    if (notUploaded) return notUploaded
    return ready.length > 0 && stop ? 'Connections can be added once the agent has finished.' : undefined
  })()
  // Those chosen last first: with many skills, the + menu's few are those the user goes back to,
  // in any browser.
  const preferences = usePreferences()
  const { recentCommands } = usePreferencesSnapshot()
  const ordered = useMemo(() => byRecentUse(commands, recentCommands), [commands, recentCommands])

  // While dictating, the draft is what it was as that started (`dictationBase`) with what is
  // heard so far after its words, rewritten as more is heard and as the browser changes its guess,
  // none of which is anything to undo. What is kept of it once it stops is then one change, made
  // from the draft as it was, as if typed at once.
  const dictationBase = useRef<DraftDocument>(undefined)
  const dictationSaid = useRef('')
  const dictationSettled = useRef('')
  dictationSaid.current = dictation.said
  dictationSettled.current = dictation.state.final.trim()

  // Changes the draft from outside it. A browser gives an editor the focus as its cursor is
  // placed, which a change does: the field knows it is not being gone to (`changing`), and
  // whatever had the focus has it back, unless the draft is where to carry on (`focus`), which
  // then has the focus first, with its cursor where it was. While dictating, external changes
  // apply to the draft underneath the preview (`dictationBase`) and rebase the preview on top,
  // so that e.g. stopping the agent never loses a queued steer.
  const changing = useRef(false)
  const rebasing = useRef(false)
  const change = (focus: boolean, make: (field: BillowEditorHandle<DraftRegistry>) => void, raw = false) => {
    const field = editor.current
    if (!field) return
    const had = document.activeElement
    const rebase = !raw && dictationBase.current !== undefined
    changing.current = true
    if (rebase) rebasing.current = true
    try {
      if (focus) field.focus()
      if (rebase && dictationSaid.current) field.replaceDocument(dictationBase.current!, { history: 'preserve', selection: 'end' })
      make(field)
      if (rebase) {
        dictationBase.current = field.getDocument()
        if (dictationSaid.current) field.replaceDocument(withPreview(dictationBase.current, dictationSaid.current), { history: 'preserve', selection: 'end' })
      }
    } finally {
      rebasing.current = false
      changing.current = false
    }
    if (rebase) keep(withPreview(dictationBase.current!, dictationSettled.current))
    if (focus || had === document.activeElement) return
    // Where nothing had it, nothing has it again: not the draft, for a change that was not made in it.
    if (had instanceof HTMLElement && had !== document.body) had.focus({ preventScroll: true })
    else field.getElement().blur()
  }

  // The cursor is in the words, never ahead of a pill or between two: a pill is not written
  // around, only taken off, by Backspace at the start of the words, or selected with them.
  const keepInWords = () => {
    const field = editor.current
    const at = field?.getSelection()
    if (!field || !at || at.anchor !== at.focus || field.getElement() !== document.activeElement) return
    const start = draftPills(field.getDocument()).length
    if (at.focus < start) field.setSelection({ anchor: start, focus: start })
  }

  // Links just written in the draft are pills where they were written, each a change to undo on its
  // own; then whoever can tells what they are, which may make one a connection.
  const foundLinks = (urls: string[]) => {
    change(false, (field) => {
      for (const url of urls) {
        const written = withLinkForWords(field.getDocument(), asPill({ itemType: 'link', data: { url } }) as DraftLinkPill)
        if (written) apply(field, written)
      }
    })
    links?.onFound(urls)
  }

  // Adds words to the end of the draft, as a paragraph of their own.
  const append = (added: string) => change(true, (field) => {
    const { range, replacement } = appendedText(field.getDocument(), added)
    field.replaceRange(range, replacement)
  })

  const keepDictated = (said: string, requested = false) => {
    const base = dictationBase.current
    dictationBase.current = undefined
    const onMic = document.activeElement instanceof HTMLElement && 'dictationButton' in document.activeElement.dataset
    // Return focus to the draft after an explicit stop, or when the microphone itself held focus
    // and kept words will swap it away for Send; leave focus alone otherwise.
    change(requested || (said !== '' && onMic), (field) => {
      rebasing.current = true
      try {
        if (base) field.replaceDocument(base, { history: 'preserve', selection: 'end' })
        if (!said) return
        const { range, replacement } = dictatedText(field.getDocument(), said)
        field.replaceRange(range, replacement)
      } finally {
        rebasing.current = false
      }
      keep(field.getDocument())
    }, true)
  }
  useLayoutEffect(() => {
    const field = editor.current
    if (!field) return
    if (!dictation.active) {
      // It stopped with nothing to keep, as what it guessed and took back.
      if (dictationBase.current) keepDictated('')
      return
    }
    const base = dictationBase.current ??= field.getDocument()
    change(false, (editing) => editing.replaceDocument(withPreview(base, dictation.said), { history: 'preserve', selection: 'end' }), true)
    // Keep only settled words on this device while listening; interim guesses are never persisted.
    keep(withPreview(base, dictationSettled.current))
    // The latest heard in view, however long it has got.
    const scroller = fieldRef.current
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [dictation.active, dictation.said, dictation.state.final])

  // The draft as it goes: what is being said is kept in it first, so that a message that does not
  // go keeps it.
  const withSaid = () => {
    if (!dictation.active) return draft
    keepDictated(dictation.take(), true)
    return editor.current?.getDocument() ?? draft
  }

  useImperativeHandle(ref, () => ({
    focus: () => editor.current?.focus(),
    addConnection: (connection, replacing) => {
      const current = dictationBase.current ?? editor.current?.getDocument() ?? []
      const had = current.find((node) => typeof node !== 'string' && node.itemType === 'connection' && node.data.key === connection.key)
      if (had && typeof had !== 'string') {
        given.set(connection.key, connection)
        change(false, (field) => field.updateItem(had.id, connection))
        return true
      }
      const pill = asPill({ itemType: 'connection', data: connection })
      // For what it was written as, where that is still there: whoever is writing carries on
      // where they are.
      const written = replacing === undefined ? withPill(current, pill) : withPillForWords(current, pill, replacing)
      if (!written) return false
      given.set(connection.key, connection)
      change(replacing === undefined, (field) => apply(field, written))
      return true
    },
    appendToDraft: append,
  }), [])

  // The skill or command chosen is the one the draft goes with, in place of any it had.
  const choose = (chosen: ComposerCommand) => {
    change(true, (field) => {
      const current = field.getDocument()
      apply(field, withPill(current, asPill({ itemType: 'command', data: chosen }), draftCommand(current)?.id))
    })
    recordCommandUse(preferences, chosen.key)
  }

  // The draft starts with what whoever has the composer says it does, and they are told when the
  // draft says otherwise. Which of the two changed last is the one followed: a format chosen
  // elsewhere puts its pill in the draft, and a pill deleted, or had back by undoing that, is said.
  const starts = format?.value
  const startsKey = formatKey(starts)
  const followed = useRef(startsKey)
  const told = useRef<string>(undefined)
  const changeFormat = useHandler((next: DraftFormat | undefined) => format?.onChange(next))
  useLayoutEffect(() => {
    const field = editor.current
    if (!field) return
    const current = dictationBase.current ?? field.getDocument()
    const had = draftFormat(current)?.data
    if (startsKey !== followed.current) {
      followed.current = startsKey
      told.current = undefined
      if (formatKey(had) === startsKey) return
      // One chosen in place of the draft's is the one it had all along, so that undoing what was
      // written since does not bring the other back; one chosen where it had none is a step of
      // its own to undo. One taken away is not a step: it goes once the message that had it has
      // gone, which leaves nothing to undo.
      change(false, (editing) => {
        const doc = editing.getDocument()
        const pill = draftFormat(doc)
        if (starts && pill) editing.updateItem(pill.id, starts)
        else if (starts) apply(editing, withPill(doc, asPill({ itemType: 'format', data: starts })))
        else if (pill) apply(editing, withoutPill(doc, pill.id), 'preserve')
      })
      return
    }
    const has = formatKey(had) ?? 'none'
    if (formatKey(had) !== startsKey && told.current !== has) {
      told.current = has
      changeFormat(had)
    }
  }, [startsKey, draft])

  // What the viewer is looking at goes with the message unless it is taken off, as each offer
  // is once: taken off, it stays off until another offer is made, and once sent, it is not
  // offered again. Not while the draft goes with a skill, which goes alone.
  const [declined, setDeclined] = useState(initialDraft?.declinedOffer)
  const [spent, setSpent] = useState<number>()
  const offered = command || viewing?.offer === spent ? undefined : viewing
  const including = offered !== undefined && offered.offer !== declined

  // The + menu is opened by its button, and by a `/` or an `@` typed at the start of a word, which
  // is how a skill or a connection is asked for elsewhere. One typed may be meant as what it is,
  // so it stays in the draft, and the menu is only there while what is typed next looks for
  // something in it (`ComposerAddMenu`'s `tentative`): put away with nothing chosen, what was
  // typed in it is written in the draft after the one that opened it, as it would have been.
  // That one goes only once something is chosen, or with Backspace.
  const [adding, setAdding] = useState<'button' | 'typed'>()
  // How the draft is about to change, where that is known: the key pressed (`shortcut` for one
  // of the browser's or the app's), or a paste. And the `/` or `@` that opened the menu, with
  // where it is in the draft and what has been typed in the menu since.
  const about = useRef<string>(undefined)
  const opener = useRef<{ typed: string; at: number; query: string }>(undefined)
  const changeAdding = (open: boolean) => {
    if (open) {
      setAdding(opener.current ? 'typed' : 'button')
      return onCommandsWanted?.()
    }
    setAdding(undefined)
    const left = opener.current
    opener.current = undefined
    // The draft has the focus again at once, not when the menu has finished going: whoever is
    // writing is still writing, and what they type meanwhile is the draft's.
    if (left) change(true, (field) => {
      if (!left.query) return
      const cursor = field.getSelection()
      field.replaceRange(cursor && cursor.anchor === cursor.focus ? cursor : { anchor: left.at + 1, focus: left.at + 1 }, [left.query])
    })
  }
  const dropOpener = () => {
    const { typed, at } = opener.current ?? {}
    opener.current = undefined
    if (typed === undefined || at === undefined) return
    change(false, (field) => {
      const without = withoutWordsAt(field.getDocument(), at, typed)
      if (without) apply(field, without)
    })
  }
  const [tentative] = useState(() => ({
    onQuery: (query: string) => {
      if (opener.current) opener.current.query = query
    },
    onUndo: () => dropOpener(),
  }))

  // The draft changed: what it now is, and what that says to those outside it.
  const shown = useRef(opensWith)
  const changed = (next: DraftDocument) => {
    const previous = shown.current
    shown.current = next
    setDraft(next)
    if (!rebasing.current) keep(dictationBase.current ? withPreview(dictationBase.current, dictationSettled.current) : next)
    // Written in, what dictation had to say is old news.
    if (!changing.current) dictation.clearNotice()
    // On every change: a link pill replaced by typing leaves the draft as long as it was.
    if (links?.lines.length) links.onPresent(linksIn(draftWords(next)))
    // The first thing written in it.
    if (draftIsEmpty(previous) && !draftIsEmpty(next)) onCommandsWanted?.()
    const key = about.current
    about.current = undefined
    // Only what was written in it, one place after another, is looked at for what it starts: not
    // a change made from outside the draft, which is not being written.
    const cursor = changing.current ? undefined : editor.current?.getSelection()
    if (!cursor || cursor.anchor !== cursor.focus) return
    const { text, offset } = wordsAround(next, cursor.focus)
    const grew = documentLength(next) - documentLength(previous)
    // A `/` or an `@` typed opens the + menu: the key that was pressed or, from a keyboard that
    // does not say which key it was, as a phone's does not, the one character the draft grew by.
    const typed = key === '/' || key === '@' ? key : (key === undefined || key === 'Unidentified') && grew === 1 ? menuOpenerAt(text, offset) : undefined
    if (typed && !sending && menuOpenerAt(text, offset) === typed) {
      opener.current = { typed, at: cursor.focus - 1, query: '' }
      changeAdding(true)
    }
    // A link written out by hand is one once a space or a new line ends it; one pasted is told
    // of as it is pasted, and one had back by undoing is not written again.
    const link = grew > 0 && key !== 'paste' && key !== 'shortcut' ? linkEndedAt(text, offset) : undefined
    // Once the draft has settled on the change, as what the link is made changes it again.
    if (link) queueMicrotask(() => foundLinks([link]))
  }

  // The message went, so its draft is done with: unless stopping the agent has put what was
  // waiting for it in the draft meanwhile. What it starts with is its keeper's to take off.
  const clearSent = (sent: DraftDocument, viewed: DraftFocus | undefined) => {
    if (viewed) setSpent(viewed.offer)
    change(false, (field) => {
      const left = draftAfterSent(field.getDocument(), sent)
      if (left) field.replaceDocument(left, { history: 'reset', selection: 'end' })
    })
    // A composer that went while its message was on its way is not there to say the draft has gone.
    // Only its own keeping: a draft kept under the same key since, as in another tab, is not this one's to forget.
    if (!editor.current && draftKey !== undefined) forgetKeptDraftIf(draftKey, keptAt.current)
    links?.onSent()
    clearAttachments()
  }

  // Sends the draft as it is.
  const send = () => {
    const going = withSaid()
    const text = draftWords(going)
    // A command typed out in full, which was not chosen from the menu, goes as a command too.
    const typed = command || stop || attachments.length || ready.length ? undefined : leadingCommand(commands, text)
    const goesWith = command ?? typed?.command
    const message = [typed ? typed.args : text, attachments.map(({ file }) => file), goesWith, ready.length ? ready : undefined] as const
    // What the viewer is looking at goes with it unless it was taken off, and a skill goes alone.
    const viewed = goesWith || !including ? undefined : offered
    const sent = viewed ? onSend(...message, viewed) : onSend(...message)
    if (typeof sent === 'boolean') {
      setSending(false)
      if (sent) clearSent(going, viewed)
      return
    }
    setSending(true)
    void sent.then(
      (went) => {
        setSending(false)
        if (went) clearSent(going, viewed)
      },
      () => setSending(false),
    )
  }

  // A message that waited on its links goes once none is connecting, which is the making's to
  // say, not an event here. With what they were made: the draft has each as a pill by then. One
  // that cannot go after all (a connection made beside a skill, say), or whose link turned out
  // to need the user's say first, is a draft again, under why.
  const cautioned = waiting.some(({ addOnSend }) => addOnSend)
  useEffect(() => {
    if (!queued || connecting) return
    setQueued(false)
    if (sendable && !cautioned) send()
    else setSending(false)
  }, [queued, connecting])

  useLayoutEffect(() => {
    const field = editorRef.current!
    const sizing = sizingRef.current!
    const measure = measureRef.current!

    const updateLayout = () => {
      // Always measure at the compact width: the wider expanded field may fit the
      // same text on one line, which would otherwise make the layout oscillate.
      const lineHeight = Number.parseFloat(getComputedStyle(measure).lineHeight)
      setExpanded(measure.getBoundingClientRect().height > lineHeight + 1)
      // Only measure the fixed-width probes, never the animated field. Otherwise
      // each animation frame changes the target and restarts the height transition.
      field.style.setProperty('--composer-line-height', `${lineHeight}px`)
      field.style.setProperty('--composer-field-height', `${sizing.getBoundingClientRect().height}px`)
    }

    updateLayout()
    const observer = new ResizeObserver(updateLayout)
    observer.observe(measure)
    observer.observe(sizing, { box: 'border-box' })
    return () => observer.disconnect()
  }, [])

  return (
    <div>
      <ComposerProblem
        message={problem?.message}
        onDismiss={() => {
          problem?.onDismiss()
          editor.current?.focus()
        }}
      />
      <form
        ref={formRef}
        data-file-drag={isFileDragActive || undefined}
        className="relative overflow-clip rounded-[23px] bg-kumo-elevated ring-1 ring-kumo-line transition-shadow duration-100 hover:ring-kumo-focus/8 has-focus-visible:ring-kumo-focus/8 data-file-drag:ring-kumo-focus/8 motion-reduce:transition-none"
        {...dropHandlers}
        onPointerEnter={onCommandsWanted}
        aria-busy={sending || undefined}
        onSubmit={(event) => {
          event.preventDefault()
          if (!canSend) return
          // Sending a message adds those the user was cautioned about, which then hold it as any
          // link connecting does, to be sent once they are. Steering or a command takes words
          // alone, so there they go as the links they are.
          const toAdd = stop || command ? [] : waiting.filter(({ addOnSend }) => addOnSend)
          if (toAdd.length > 0) {
            for (const { addOnSend } of toAdd) addOnSend!()
            return
          }
          editor.current?.focus()
          if (connecting) {
            // What is being said is in the draft by the time it goes.
            withSaid()
            setSending(true)
            setQueued(true)
            return
          }
          send()
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          aria-label="Attach files or photos"
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            if (files.length) addDraftFiles(files)
          }}
        />
        {/* What is being sent goes as it is: its connections and files cannot be taken off meanwhile.
            One that still waits on a link has not gone: taking the link's line off sends it without. */}
        <div inert={sending && !queued}>
          <ComposerConnectionLines
            connections={waiting}
            onRemove={(key) => {
              links?.onRemove(key)
              editor.current?.focus()
            }}
          />
          <ComposerAttachmentTray
            attachments={attachments}
            onRemove={(id) => {
              removeAttachment(id)
              editor.current?.focus()
            }}
            // Its button goes as it is tried again, so the draft is where to carry on from.
            onRetry={uploads && ((file) => {
              uploads.onRetry(file)
              editor.current?.focus()
            })}
          />
          <ComposerNote refusal={refusal} />
          <ComposerFocusLine
            focus={including ? offered : undefined}
            onRemove={() => {
              setDeclined(offered?.offer)
              // Its button goes with it, so the draft is where to carry on from.
              editor.current?.focus()
            }}
          />
          {/* Said to a screen reader while it is off, as its line goes with its button. */}
          <span role="status" className="sr-only">{offered && !including ? `The agent won’t see ${focusSpoken(offered)}` : ''}</span>
          <ComposerDictationNotice id={dictatedId} notice={dictation.state.notice} />
        </div>
        {/* What the draft holds besides its words, and what the agent will see beside it, said as
            they change: its pills are out of the cursor's reach, and the line over it further
            still, so they are not come across by reading the draft. */}
        <span className="sr-only" role="status">
          {[
            ...(including ? [`Agent sees ${focusSpoken(offered)}`] : []),
            ...pills.map(pillLabel),
            ...(attachments.length > 0 ? [attachmentsLabel(attachments)] : []),
            ...waiting.flatMap(({ title, note, caution }) => (caution && note ? [`${title}: ${note}. Sending adds it anyway.`] : [])),
          ].join(', ')}
        </span>
        <span id={removalHint} className="sr-only">Backspace at the start of the message removes what it holds, the last added first.</span>
        {/* Said apart, as it is taken off another way: only once there is nothing else to delete. */}
        <span id={focusHint} className="sr-only">Backspace in an empty message takes off what the agent sees.</span>
        <div
          ref={editorRef}
          data-expanded={expanded || undefined}
          data-two-actions={(stop && (showSend || showMic)) || undefined}
          className="composer relative"
        >
          <div className="composer-editor absolute overflow-clip">
            <BillowEditor
              ref={editor}
              registry={registry}
              defaultValue={opensWith}
              createId={newId}
              validateDocument={draftAllowed}
              // Enter sends, and Shift with it is a new line. Not while an IME is composing,
              // which the editor sees to.
              enterBehavior="submit"
              // Nor while dictating, which writes it meanwhile.
              readOnly={sending || dictation.active}
              // What is being sent keeps the focus, to carry on from once it has gone: a field
              // that cannot be written in is otherwise one a browser takes the focus from.
              tabIndex={0}
              placeholder="Ask anything…"
              data-dictating={dictation.active || undefined}
              style={dictation.active && dictatingSays ? { '--composer-placeholder': JSON.stringify(dictatingSays) } as CSSProperties : undefined}
              aria-label="Message"
              aria-describedby={[pills.length > 0 && removalHint, including && focusHint, dictation.state.notice && dictatedId].filter(Boolean).join(' ') || undefined}
              // A phone's keyboard then labels its return key for sending, which Enter does.
              enterKeyHint="send"
              data-expanded={expanded || undefined}
              data-sending={sending || undefined}
              className={`${DRAFT_FIELD} composer-input block min-w-0 text-kumo-default outline-none data-expanded:[scrollbar-gutter:stable] data-sending:text-kumo-subtle`}
              onChange={changed}
              // Given the focus by anything but a press in it, such as a menu that closed, the
              // cursor is where it was, rather than at the start, where a browser puts it.
              onPointerDown={() => (pressed.current = true)}
              onPointerUp={() => (pressed.current = false)}
              onPointerCancel={() => (pressed.current = false)}
              onFocus={() => {
                const last = pressed.current || changing.current ? null : editor.current?.getLastSelection()
                if (last) editor.current?.setSelection(last)
              }}
              // Once the editor has settled on where the cursor is, as putting it elsewhere
              // changes that again.
              onSelectionChange={(selection) => {
                if (selection && selection.anchor === selection.focus) queueMicrotask(keepInWords)
              }}
              onSubmit={() => formRef.current?.requestSubmit()}
              onBeforeEditorKeyDown={(event) => {
                // While dictating, which leaves it read only, Escape stops, and Enter sends what is
                // being said with the draft, as ever.
                if (dictation.active && event.key === 'Escape') {
                  event.preventDefault()
                  return dictation.onStop()
                }
                if (dictation.active && event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  if (!event.repeat) formRef.current?.requestSubmit()
                  return
                }
                // Before the key does anything, so that what is typed right after a key that
                // moved the cursor is typed in the words.
                keepInWords()
                // What it types may open the + menu, once it is in the draft. With whatever else a
                // keyboard needs for it, but not as a shortcut of the browser's or the app's.
                about.current = event.metaKey || (event.ctrlKey && !event.altKey) ? 'shortcut' : event.key
                // Backspace in a draft with nothing in it, not so much as a space, takes off what
                // the viewer is looking at, as it would the last of the pills it holds. Pressed, not
                // held: one held to clear the draft stops there. And not one an IME is given.
                const plain = !event.repeat && !event.isComposing && !event.metaKey && !event.ctrlKey && !event.altKey
                if (event.key === 'Backspace' && plain && including && attachments.length === 0 && documentLength(editor.current?.getDocument() ?? []) === 0) {
                  event.preventDefault()
                  return setDeclined(offered.offer)
                }
                // Enter held down sends once.
                if (event.key === 'Enter' && !event.shiftKey && event.repeat) event.preventDefault()
              }}
              onBeforeEditorPaste={(event) => {
                const pasted = event.clipboardData
                about.current = 'paste'
                if (!pasted) return
                if (pasted.files.length) {
                  event.preventDefault()
                  return addDraftFiles(pasted.files)
                }
                // Pasted as it is; whoever can tells what its links are, once they are in the draft.
                const found = linksIn(pasted.getData('text/plain'))
                if (found.length) queueMicrotask(() => foundLinks(found))
              }}
            />
          </div>
          {/* The draft at the widths it is not at, to measure: over the buttons, which says how
              tall the field is there, and on the one line beside them, which says whether it fits. */}
          <div
            ref={sizingRef}
            aria-hidden="true"
            className={`${DRAFT_FIELD} pointer-events-none invisible absolute top-3 right-2 left-4 pr-4 [scrollbar-gutter:stable]`}
          >
            <ComposerDraftCopy draft={draft} />
          </div>
          <div
            ref={measureRef}
            aria-hidden="true"
            className={`${DRAFT_TEXT} pointer-events-none invisible absolute top-[10px] right-[var(--composer-end)] left-[var(--composer-start)]`}
          >
            <ComposerDraftCopy draft={draft} />
          </div>
          <ComposerPillTooltip field={fieldRef} draft={draft} />
          <ComposerWaveform active={dictation.state.status === 'listening'} heard={dictation.said} />
          <div className="absolute bottom-1.5 left-1.5 flex">
            <ComposerAddMenu
              anchorRef={formRef}
              fieldRef={fieldRef}
              inPlace={addMenuInPlace}
              {...addActions}
              open={adding !== undefined}
              onOpenChange={changeAdding}
              onChoose={dropOpener}
              tentative={adding === 'typed' ? tentative : undefined}
              commands={sending ? undefined : { items: ordered, onChoose: choose, loading: commandsLoading }}
              onUpload={() => fileInputRef.current?.click()}
            />
          </div>
          <div className="absolute right-1.5 bottom-1.5 flex items-center gap-1">
            {hasSlot && (
              <div ref={slotRef} className="flex min-w-0 items-center gap-1">
                {endSlot}
              </div>
            )}
            {showMic && (
              <ComposerDictationButton
                status={dictation.state.status}
                disabled={dictation.disabled}
                onToggle={dictation.onToggle}
                onStop={dictation.onStop}
                // Send's look where it stands for it; before Stop it steps back, as Send does beside it.
                variant={stop ? 'ghost' : 'secondary'}
                className={`${COMPOSER_BUTTON} ${swapped ? 'composer-swap-in' : ''}`}
              />
            )}
            {stop && (
              <Button
                // Beside Send it steps back, so Enter's button is the one that stands out.
                variant={showSend ? 'ghost' : 'secondary'}
                icon={<StopIcon weight="fill" />}
                aria-label="Stop"
                title="Stop"
                disabled={stopping}
                onClick={() => {
                  const stopped = stop.onStop()
                  if (stopped === false) return
                  setStopping(true)
                  // A failed stop may still have dropped them on the server, so they stay in the draft.
                  // The button goes once the agent has stopped; the draft is where to carry on.
                  if (stop.waiting.length) append(stop.waiting.join('\n\n'))
                  else editor.current?.focus()
                  stopped.catch(() => setStopping(false))
                }}
                className={COMPOSER_BUTTON}
              />
            )}
            {!showMic && showSend && (
              <Button
                type="submit"
                icon={<ArrowUp02Icon weight="bold" />}
                aria-label="Send"
                disabled={!canSend}
                className={`${COMPOSER_BUTTON} ${swapped && dictation.supported ? 'composer-swap-in' : ''}`}
              />
            )}
          </div>
        </div>
      </form>
    </div>
  )
}
