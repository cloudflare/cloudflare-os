import type { AiChatMessage } from '@gadgets/workshop-shared/api'
import { Tag } from '@gadgets/ui'
import { transcriptLines } from './chatTranscriptText'

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * A page of a chat as an admin reads it under a grant: what each person and agent wrote, as
 * written, in order, with a line for what else happened (`transcriptLines`). It is for reading
 * what was said, not for replaying the chat: what a message held besides its words is counted
 * under it and not shown.
 */
export const ChatTranscript = ({ messages }: { messages: AiChatMessage[] }) => {
  const lines = transcriptLines(messages)
  if (lines.length === 0) return <p className="py-4 text-kumo-subtle">Nothing was said on this page of the chat.</p>
  return (
    <ol aria-label="Messages" className="flex flex-col">
      {lines.map((line) => line.kind === 'event'
        ? (
            <li key={line.sequence} className="border-t border-kumo-line py-2.5 text-sm text-kumo-subtle first:border-t-0">
              {line.text} · <time dateTime={line.at.toISOString()}>{TIME.format(line.at)}</time>
            </li>
          )
        : (
            <li key={line.sequence} className="flex flex-col gap-1 border-t border-kumo-line py-3 first:border-t-0">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-kumo-subtle">
                <span className="font-medium text-kumo-default">{line.author}</span>
                {line.by !== 'user' && <Tag>{line.by === 'gadget' ? 'Gadget' : 'Agent'}</Tag>}
                <time dateTime={line.at.toISOString()}>{TIME.format(line.at)}</time>
              </p>
              {line.text && <p className="wrap-anywhere whitespace-pre-wrap text-kumo-default">{line.text}</p>}
              {line.also.length > 0 && <p className="text-sm text-kumo-subtle">Not shown here: {line.also.join(', ')}.</p>}
            </li>
          ))}
    </ol>
  )
}
