import { useRef, useState, type ReactNode } from 'react'
import type { ChatMode, MessageFocus, MessageFormatRef, SlashCommandChoice } from '@gadgets/workshop-shared/api'
import { AssistantPresence } from '@/blocks/AssistantPresence'
import { ChatStart, type ChatStartProps } from '@/blocks/ChatStart'
import { Composer, type ComposerHandle, type ComposerProps } from '@/blocks/Composer'
import type { ComposerConnection } from '@/blocks/ComposerConnectionLines'
import type { DraftFocus } from '@/blocks/composerDraft'
import { AddConnection, type AddedConnection } from '@/connections/AddConnection'
import type { AddableService } from '@/connections/connectionChoices'
import { ConnectResource } from '@/connections/SetUpConnection'
import type { ComposerCommand } from '@/blocks/composerCommand'
import { MessageList } from '@/blocks/MessageList'
import { UserMessage, type UserMessagePart } from '@/blocks/UserMessage'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useHandler } from '@/hooks/useHandler'
import { useUnsentWork } from '@/hooks/unsentWork'
import { ChatLayout } from '@/layouts/ChatLayout'
import { StartLayout } from '@/layouts/StartLayout'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import type { DraftConnection } from './startConversation'
import { THINKING } from './statusWords'
import { handOverFirstMessage, type FirstMessage } from './firstMessage'
import { startWithFormat, type StartFormat } from './startWithFormat'
import { ComposerMenu } from './ComposerMenu'
import { describeModelProblem, useDefaultModel } from './useDefaultModel'
import { useChatCommands } from './useChatCommands'
import { useLinkConnections } from './useLinkConnections'
import { useComposerOffers } from './useComposerOffers'
import { useDraftUploads } from './useDraftUploads'
import { WorkspaceStorageNotice } from '@/workspaces/WorkspaceStorageNotice'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { useViewing } from './useViewing'
import { messageFocusOf, offersUpToNow } from './viewing'
import type { Attachable } from './uploadAttachments'

// The words of a message, as the parts it is drawn in, those there are.
const words = (text: string): UserMessagePart[] => (text ? [{ type: 'text', text }] : [])

// As the message will be drawn: the skill as what it is, then what was written; or what is sent
// for a format or a template (`startWithFormat`), with its name as what it is; with what its
// sender was looking at ahead of its words.
const shownOf = ({ text, files, command, format, focus }: { text: string; files: File[]; command?: ComposerCommand; format?: StartFormat; focus?: DraftFocus }): FirstMessage => {
  const named = !command && format ? startWithFormat(format, text) : undefined
  const at = named?.formats[0]
  return {
    parts: command
      ? [{ type: 'command', name: command.name }, ...words(text && ` ${text}`)]
      : named && at
        ? [...words(named.text.slice(0, at.position)), { type: 'format', noun: at.noun, icon: at.icon }, ...words(named.text.slice(at.position + at.length))]
        : words(text),
    attachments: files.map((file, index) => ({ id: String(index), name: file.name || 'Attached file', mimeType: file.type })),
    ...(focus && { focus: { title: focus.title, spot: focus.spot } }),
  }
}

/** Where a conversation that was started is. */
export type StartedChat = { workspaceId: string; chatId: number }

/** What a chat is called until it is given a title. */
export const NEW_CHAT_TITLE = 'New Chat'

export type NewChatPaneProps = {
  header?: ReactNode
  /**
   * Over the message while it is sent, where `header` is for the greeting: as the chat's header
   * will be, so that nothing moves as it opens.
   */
  sendingHeader?: ReactNode
  /**
   * At the far end of the header, both before and while the message is sent, as the chat's is: what
   * its workspace has made (`ChatLibraryPicker`), so that it is there before the chat is.
   */
  headerEnd?: ReactNode
  /** Greet with this and the composer in the middle of the page until the first message is sent. */
  greeting?: string
  /** Shown in place of the mascot and greeting when starting a chat in an existing workspace. */
  workspaceHero?: ChatStartProps['workspaceHero']
  /**
   * The format the first message asks for something as (a Document, a Spreadsheet, …), which the
   * composer starts with, and the way to start with none after all.
   */
  format?: StartFormat & { onRemove: () => void }
  /** Starred workspaces and library items shown under the composer on the bare start page. */
  shortcuts?: ChatStartProps['shortcuts']
  /** Optional custom launcher rendered under the composer in place of `shortcuts`. */
  belowComposer?: ChatStartProps['belowComposer']
  /**
   * Starts the conversation with its first message and the files it carries, each as it is in
   * the workspace it starts in where it was uploaded there already, `formats` saying where the
   * message names a format and `connections` what it is given, wherever each was made; or with a
   * skill and the words it is given (see `startConversation`). `focus` is what its sender was
   * looking at beside the page, in the workspace it starts in.
   */
  start: (text: string, files: Attachable[], modelId: string, command?: ComposerCommand, formats?: MessageFormatRef[], connections?: DraftConnection[], focus?: MessageFocus, mode?: ChatMode) => Promise<StartedChat>
  /**
   * The workspace the conversation starts in, where it exists already, as one chosen or one made
   * for it (`ensureWorkspace`): its commands are offered, and where the user builds in it,
   * connections can be added to the first message, as to any other.
   */
  startIn?: string
  /** The commands of the workspace it starts in (`startIn`), each as that workspace knows it. */
  listCommands: () => Promise<SlashCommandChoice[]>
  /**
   * Makes the workspace it will start in, for one that has none yet, so that its commands can be
   * offered and connections added before the first message is sent: it is then given as
   * `startIn`. Rejects with why it could not.
   */
  ensureWorkspace?: () => Promise<void>
  /** The workspace `ensureWorkspace` made, once it has: the viewer's own, though it is not listed until it has a chat. */
  madeWorkspaceId?: string
  /** What the composer starts with written in it, to be changed before it is sent. */
  initialText?: string
  /**
   * How much the workspace it starts in stores, once that says (`WorkspaceMetadata.storageBytes`):
   * said over the composer, and what its files are asked room for as they are added.
   */
  storageBytes?: number
  /**
   * Where the draft is kept on this device as it is written (`prefs/keptDrafts`), which the
   * composer opens with unless it is given something to start with (`initialText`).
   */
  draftKey?: string
  /** The conversation exists: open it. */
  onStarted: (chat: StartedChat) => Promise<unknown>
}

/**
 * The start of a conversation: sending the first message creates it, and it is then opened. It
 * can start with one of the commands of the workspace it starts in; where there is none yet, one
 * is made for it as its composer is first pointed at or written in, so that its commands are
 * read by the time they are looked for, and never for a page that is only seen.
 */
export const NewChatPane = ({ header, sendingHeader = header, headerEnd, greeting, workspaceHero,   format,
  shortcuts,
  belowComposer,
  start, onStarted, startIn, listCommands, ensureWorkspace, madeWorkspaceId, initialText, draftKey, storageBytes }: NewChatPaneProps) => {
  const model = useDefaultModel()
  // What the viewer is looking at in a gadget beside the page, which the first message can say
  // where it starts in that gadget's workspace.
  const viewing = useViewing(startIn)
  // Until they are read, the + menu's list of them says so.
  const { commands, loading: commandsLoading } = useChatCommands(startIn ?? '', listCommands, startIn !== undefined)
  const connection = useConnectionNotice()
  // As the page has it once the conversation is made, not as the message was sent: what was
  // opened from the library meanwhile is what it opens with beside it.
  const started = useHandler(onStarted)
  // The message being sent, as it was written and with the skill or format it started with, shown
  // until the conversation opens; or why it could not be sent.
  const [pending, setPending] = useState<{ text: string; files: File[]; command?: ComposerCommand; format?: StartFormat; focus?: DraftFocus }>()
  // Unsent until it has gone, as the greeting's composer that held it is gone while it is sent:
  // nothing such as a switch of design is to take the page and the draft it is put back in away.
  useUnsentWork(pending !== undefined)
  const [problem, setProblem] = useState<string>()
  // How the chat it starts will keep its changes: Review, unless the user picks Auto first.
  const [mode, setMode] = useState<ChatMode>('review')
  // A workspace that has read sensitive data permits no Auto, and starts the chat in Review
  // whatever was picked (`startConversation`): the menu says so before it is sent.
  const workspaces = useWorkspaces()
  const restricted = startIn !== undefined && workspaces.status === 'ready' && workspaces.workspaces.find(({ id }) => id === startIn)?.containsRestrictedData === true
  // A message that did not go, for the greeting's composer, which is gone while it is sent, to
  // start from when it comes back: with the connections it was given, whose links are no longer
  // written in it.
  const [unsent, setUnsent] = useState<ComposerProps['initialDraft']>(() => initialText ? { text: initialText, files: [] } : undefined)
  useDocumentTitle('New chat')
  // Add a connection is open, at the service chosen for it; and the connections made for the draft,
  // by their pill's key.
  const composer = useRef<ComposerHandle>(null)
  const [adding, setAdding] = useState<{ open: boolean; start?: AddableService }>({ open: false })
  const added = useRef(new Map<string, AddedConnection>())
  // Put away, it keeps the service it was at, whose page is the one that closes.
  const [changeAdding] = useState(() => (open: boolean) => setAdding((current) => ({ ...current, open })))
  const [onAdded] = useState(() => async (made: AddedConnection) => {
    // By the workspace too, as each numbers its own: one made in another is not this one.
    const key = `gatekeeper:${made.workspaceId}:${made.gatekeeperId}`
    added.current.set(key, made)
    composer.current?.addConnection({ key, title: made.description.title, kind: made.kind, service: made.service, snippet: made.description.snippet })
  })
  // A connection is made in the workspace the chat starts in, which is made for it where there is none yet.
  const connect = (service: AddableService) => {
    if (startIn !== undefined) return setAdding({ open: true, start: service })
    if (!ensureWorkspace || connection?.blocked()) return
    setProblem(undefined)
    ensureWorkspace().then(() => setAdding({ open: true, start: service }), (error: unknown) => setProblem(`Couldn’t add a connection: ${error instanceof Error ? error.message : String(error)}`))
  }
  // The format or the template chosen from the + menu, in place of the one the page opened with.
  // Its formats and templates are read once the composer is pointed at or written in.
  const [chosen, setChosen] = useState<StartFormat>()
  // The page's own format is what coming to it asked for, and may only be known once the formats
  // are read: it then takes the place of one the draft was kept with, which is had back before.
  const [pageFormat, setPageFormat] = useState(format?.noun)
  if (format?.noun !== pageFormat) {
    setPageFormat(format?.noun)
    if (format) setChosen(undefined)
  }
  const startsWith = chosen ?? format
  const [offersWanted, setOffersWanted] = useState(false)
  const offers = useComposerOffers({ wanted: offersWanted, builds: startIn !== undefined || ensureWorkspace !== undefined, workspaceId: startIn, ownWorkspaceId: madeWorkspaceId, newWorkspace: ensureWorkspace !== undefined, onConnect: connect, onStartWith: setChosen, onDraft: (text) => composer.current?.appendToDraft(text) })
  const addActions = { offers }
  // The draft says when it no longer starts with it, its pill deleted, or does again.
  const composerFormat = {
    value: startsWith && { noun: startsWith.noun, icon: startsWith.icon, template: startsWith.template, description: startsWith.description },
    onChange: (next: StartFormat | undefined) => {
      setChosen(next)
      if (!next) format?.onRemove()
    },
  }
  // A link in the first message is a connection as in any other, the workspace made for the first of them.
  const links = useLinkConnections(startIn, composer, added, ensureWorkspace)
  // Its files go up as they are added, into the workspace it starts in, made for the first of them.
  const uploads = useDraftUploads(startIn, ensureWorkspace, storageBytes)
  const storage = <WorkspaceStorageNotice storageBytes={storageBytes} className="mb-2" />
  const linkForm = links?.form && <ConnectResource {...links.form} />
  // A failure leaves the commands unread; sending still makes the workspace as it goes.
  const onCommandsWanted = () => {
    setOffersWanted(true)
    if (startIn === undefined) void ensureWorkspace?.().catch(() => undefined)
  }

  // Resolves to whether the conversation was started; the composer keeps the draft until it has.
  const send = async (text: string, files: File[], command?: ComposerCommand, connections?: ComposerConnection[], focus?: DraftFocus) => {
    if (pending || connection?.blocked()) return false
    if (model.status !== 'ready') {
      setProblem(describeModelProblem(model))
      return false
    }
    setProblem(undefined)
    // A skill is sent as itself, so a format does not go with it.
    const asked: StartFormat | undefined = command || !startsWith ? undefined : { noun: startsWith.noun, icon: startsWith.icon, template: startsWith.template }
    // Nor does what the viewer was looking at, which otherwise goes where its pill was left on.
    const viewed = command ? undefined : focus
    const spendOffers = offersUpToNow()
    setPending({ text, files, command, format: asked, focus: viewed })
    try {
      const message = asked ? startWithFormat(asked, text) : { text, formats: undefined }
      // The connections after the words, each where its capsule shows it. A skill takes none.
      const given = command ? [] : connections?.flatMap(({ key }) => added.current.get(key) ?? []) ?? []
      const chat = await start(message.text, uploads?.attachable(files) ?? files, model.id, command, message.formats, given, viewed && messageFocusOf(viewed), mode)
      if (!command) spendOffers()
      // Drawn by the chat as it is here until its history is read, so it doesn't blink out.
      handOverFirstMessage(chat.workspaceId, chat.chatId, shownOf({ text, files, command, format: asked, focus: viewed }))
      await started(chat)
      return true
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
      setPending(undefined)
      // What it was looking at was offered and left off: the draft given back does not take it up again.
      setUnsent({ text, files, command, connections, declinedOffer: !command && viewing && !focus ? viewing.offer : undefined, unsent: true })
      return false
    }
  }

  // The model, and how thinking is shown, before the send button. How its changes are kept too,
  // until the first message goes, which takes the one chosen: the chat it becomes changes it after.
  const modelPicker = <ComposerMenu mode={{ mode: restricted && mode === 'auto' ? 'review' : mode, restricted, onChange: pending ? undefined : setMode }} modelId={model.status === 'ready' ? model.id : undefined} onProblem={setProblem} />
  const composerProblem = problem === undefined ? undefined : { message: problem, onDismiss: () => setProblem(undefined) }

  // Once something is said, it is shown as the conversation it becomes; if it could not be sent,
  // nothing was, and the page is as it was.
  if (greeting !== undefined && !pending) {
    return (
      <StartLayout header={header} headerEnd={headerEnd}>
        <ChatStart ref={composer} greeting={greeting} workspaceHero={workspaceHero} notice={storage} onSend={send} initialDraft={unsent} draftKey={draftKey} commands={commands} commandsLoading={commandsLoading} onCommandsWanted={onCommandsWanted} format={composerFormat} viewing={viewing} uploads={uploads?.composer} problem={composerProblem} shortcuts={shortcuts} belowComposer={belowComposer} addActions={addActions} links={links?.draft} endSlot={modelPicker} autoFocus />
        {startIn !== undefined && <AddConnection workspaceId={startIn} open={adding.open} start={adding.start} onOpenChange={changeAdding} to="this chat" onAdded={onAdded} />}
        {linkForm}
      </StartLayout>
    )
  }

  return (
    // The message being sent has its format in it, so the composer under it starts with none,
    // and with nothing in view, which that message says.
    // Its links are the greeting's composer's, where that is what was sent from, and so are the
    // uploads: a file given to this one while the greeting's message goes is not the draft's, which
    // comes back without it if the message does not go, and would hold a place among its files unseen.
    <ChatLayout header={sendingHeader} headerEnd={headerEnd} composer={<>{storage}<Composer ref={composer} onSend={send} commands={commands} commandsLoading={commandsLoading} onCommandsWanted={onCommandsWanted} format={pending ? undefined : composerFormat} viewing={pending ? undefined : viewing} uploads={greeting === undefined ? uploads?.composer : undefined} problem={composerProblem} addActions={addActions} links={greeting === undefined ? links?.draft : undefined} endSlot={modelPicker} /></>}>
      {/* In the conversation's own list, so it is where the conversation this becomes will be. */}
      <MessageList messages={[]}>
        {pending && <UserMessage {...shownOf(pending)} pending />}
        <AssistantPresence working={Boolean(pending)} status={THINKING} />
      </MessageList>
      {greeting === undefined && linkForm}
    </ChatLayout>
  )
}
