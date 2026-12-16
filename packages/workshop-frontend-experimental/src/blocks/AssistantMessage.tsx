import type { ReactNode } from 'react'
import { Markdown, type MarkdownFiles } from '@gadgets/ui'
import { InlineView } from './InlineView'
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
  /**
   * How it came about (see `thinkingOf`): above the message while open, with the way to switch it among
   * its actions. Above the first of its bubbles, where it has several, and the button on the last.
   */
  thinking?: { open: boolean; onToggle: () => void; content: ReactNode; shownAlready?: boolean }
  /** Sends what one of its views suggested, as the viewer's own message (`InlineView`'s `onSend`). */
  onSendSuggestion?: (message: string) => Promise<boolean>
  /** The files it refers to, where it pinned any. Without them, one it refers to is only named. */
  files?: MessageFiles
}

/**
 * What the agent said. Prose is a bubble, and each view it drew is a bubble of its own in the run
 * (`MessageBubble`'s `view`), live, in order; what can be done with the message is on the last.
 * Copied, it is the Markdown it was written in.
 */
export const AssistantMessage = ({ text, parts, joins, onMarkUnread, developerCopies, details, thinking, onSendSuggestion, files }: AssistantMessageProps) => {
  const trace = thinking && { open: thinking.open, content: thinking.content, shownAlready: thinking.shownAlready }
  const button = thinking && { open: thinking.open, onToggle: thinking.onToggle }
  const drawnFiles: MarkdownFiles | undefined = files && {
    link: (file) => <MessageFileLink files={files} {...file} />,
    image: (file) => <MessageFileImage files={files} {...file} />,
  }
  if (!parts || (parts.length === 1 && parts[0].type === 'text')) {
    return (
      <MessageBubble role="assistant" joins={joins} onMarkUnread={onMarkUnread} copyText={text} developerCopies={developerCopies} details={details} thinking={button} trace={trace}>
        <Markdown files={drawnFiles}>{parts?.[0]?.type === 'text' ? parts[0].text : text}</Markdown>
      </MessageBubble>
    )
  }
  const last = parts.length - 1
  return (
    // Spaced as the conversation is, so the bubbles find each other and tuck together as a run.
    <div className="flex flex-col gap-2">
      {parts.map((part, index) => {
        const ends = index === last
        const bubble = {
          role: 'assistant',
          joins: { above: index === 0 && joins?.above, below: ends && joins?.below },
          onMarkUnread: ends ? onMarkUnread : undefined,
          developerCopies: ends ? developerCopies : undefined,
          copyText: ends ? text : undefined,
          details: ends ? details : undefined,
          thinking: ends ? button : undefined,
          trace: index === 0 ? trace : undefined,
        } as const
        return part.type === 'text'
          ? <MessageBubble key={index} {...bubble}><Markdown files={drawnFiles}>{part.text}</Markdown></MessageBubble>
          : (
            <MessageBubble key={index} {...bubble} view>
              <InlineView html={part.html} title={part.title} error={part.error} onSend={onSendSuggestion} readFile={files?.read} />
            </MessageBubble>
          )
      })}
    </div>
  )
}
