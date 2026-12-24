import type { ReactNode } from 'react'
import { Markdown, type MarkdownFiles } from '@gadgets/ui'
import { InlineView, InlineViewDraft } from './InlineView'
import type { InlineViewFileReader } from './inlineViewFrame'
import { MessageBubble, type MessageBubbleProps, type MessageDetails, type MessageJoins } from './MessageBubble'
import { MessageFileImage } from './MessageFileImage'
import { MessageFileLink } from './MessageFileLink'

/** A stretch of what the agent said: prose, or a live view it drew between `<inline-html>` tags. */
export type AnswerPart =
  | { type: 'text'; text: string }
  | {
      type: 'view'
      html: string
      title?: string
      /** Why it must not run, such as that it has nothing in it. */
      error?: string
      /** Its block is still being written, in a reply that is being drafted. */
      drawing?: boolean
    }

/**
 * The files of its workspace a reply refers to by `worktree://`, to download, show or have its
 * views read: only those it pinned as it was written, as they were then. `source` is the URL as
 * the reply has it.
 */
export type MessageFiles = {
  /** Whether the reply pinned `source`, so that it can be read. */
  has: (source: string) => boolean
  /** Saves the file to the device. */
  onDownload: (source: string) => Promise<void>
  /** The file's bytes and the type they are shown as, as an image; nothing for one that is not an image. */
  loadImage: (source: string, signal: AbortSignal) => Promise<{ content: Uint8Array; type: string } | undefined>
  /**
   * The file as it was pinned, for a view the reply drew to read (`InlineView`'s `readFile`): the
   * blob it is, and its bytes as they come. Rejects, naming it, for one the reply did not pin.
   */
  read: InlineViewFileReader
}

export type AssistantMessageProps = {
  /** All of it as it was written, which is what copying it gives. */
  text: string
  /** It in order, where it is more than prose. Without them it is all `text`, as Markdown. */
  parts?: AnswerPart[]
  joins?: MessageJoins
  /** Marks the chat unread from the message on. */
  onMarkUnread?: () => void
  /** In developer mode, what else its more menu can copy. */
  developerCopies?: MessageBubbleProps['developerCopies']
  /** What there is to know about the message (see `messageInfo`), shown under it while open. */
  details?: MessageDetails
  /** How it came about (see `thinkingOf`): shown above the message while `open`. */
  thinking?: {
    open: boolean
    content: ReactNode
    shownAlready?: boolean
    toggle?: { label: string; visible: boolean; disabled?: boolean; animated?: boolean; seenKey?: string; onSeen?: () => void; onToggle: () => void }
  }
  /** Its text was already streaming inline right before it committed: keep it in place without re-animating. */
  streamedAlready?: boolean
  /** Hide the footer actions until hovered or focused (for intermediate or earlier replies). */
  quietActions?: boolean
  /** Sends what one of its views suggested, as the viewer's own message (`InlineView`'s `onSend`). */
  onSendSuggestion?: (message: string) => Promise<boolean>
  /** The files it refers to, where it pinned any. Without them, one it refers to is only named. */
  files?: MessageFiles
}

/**
 * The live reply as it streams in, drawn in the exact inline prose layout of `AssistantMessage` so
 * nothing shifts when the finished message takes its place. Live views still being written are
 * framed as outlined draft cards.
 */
export const AssistantDraft = ({ text, parts }: { text: string; parts?: AnswerPart[] }) => {
  const list: AnswerPart[] = parts && parts.length > 0 ? parts : [{ type: 'text', text }]
  return (
    <div className="flex w-full flex-col gap-3 text-[15px]/6.5 text-kumo-default/85 break-words [&_strong]:text-kumo-default [&_h1]:text-kumo-default [&_h2]:text-kumo-default [&_h3]:text-kumo-default">
      {list.map((part, index) =>
        part.type === 'text'
          ? <div key={index} className="px-3"><Markdown streaming>{part.text}</Markdown></div>
          : (
            <div key={index} className="rounded-[21px] bg-kumo-base px-4 py-3 text-kumo-default ring-1 ring-inset ring-kumo-line">
              <InlineViewDraft title={part.title} drawing={part.drawing} />
            </div>
          ),
      )}
    </div>
  )
}

/**
 * What the agent said, rendered as open inline prose. Any live views it drew (`<inline-html>`) sit
 * inline in order as outlined cards, with one action row and details panel beneath the reply.
 * Copied, it is the Markdown it was written in.
 */
export const AssistantMessage = ({ text, parts, joins, onMarkUnread, developerCopies, details, thinking, streamedAlready, quietActions, onSendSuggestion, files }: AssistantMessageProps) => {
  const trace = thinking && { open: thinking.open, content: thinking.content, shownAlready: thinking.shownAlready, toggle: thinking.toggle }
  const drawnFiles: MarkdownFiles | undefined = files && {
    link: (file) => <MessageFileLink files={files} {...file} />,
    image: (file) => <MessageFileImage files={files} {...file} />,
  }
  if (!parts || (parts.length === 1 && parts[0].type === 'text')) {
    return (
      <MessageBubble role="assistant" joins={joins} onMarkUnread={onMarkUnread} copyText={text} developerCopies={developerCopies} details={details} trace={trace} streamedAlready={streamedAlready} quietActions={quietActions}>
        <Markdown files={drawnFiles}>{parts?.[0]?.type === 'text' ? parts[0].text : text}</Markdown>
      </MessageBubble>
    )
  }
  return (
    <MessageBubble role="assistant" bleed joins={joins} onMarkUnread={onMarkUnread} copyText={text} developerCopies={developerCopies} details={details} trace={trace} streamedAlready={streamedAlready} quietActions={quietActions}>
      <div className="flex flex-col gap-3">
        {parts.map((part, index) =>
          part.type === 'text'
            ? <div key={index} className="px-3"><Markdown files={drawnFiles}>{part.text}</Markdown></div>
            : (
              <div key={index} className="rounded-[21px] bg-kumo-base text-kumo-default ring-1 ring-inset ring-kumo-line">
                <InlineView html={part.html} title={part.title} error={part.error} onSend={onSendSuggestion} readFile={files?.read} />
              </div>
            ),
        )}
      </div>
    </MessageBubble>
  )
}
