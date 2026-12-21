import { useEffect, useRef, useState } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import {
  BracesIcon, Brain03Icon, Copy01Icon, HashIcon, InformationCircleIcon, MoreHorizontalIcon, NotificationBubbleIcon, Tick02Icon,
} from '@/components/icons'
import { Button, DropdownMenu, Tooltip } from '@gadgets/ui'

export type MessageActionsProps = {
  /** What copying the message puts on the clipboard. Without it there is nothing to copy, and no Copy in more. */
  copyText?: string
  /**
   * What else can be copied, in developer mode: the message's ID, and the message as the server
   * sent it, which is made when it is copied and is nothing for one that is not loaded.
   */
  developerCopies?: { id: string; json: () => string | undefined }
  /** Marks the chat unread from this message on. Left out where it is not the viewer's to mark. */
  onMarkUnread?: () => void
  /** The message's details can be shown under it: whether they are, and the way to switch. */
  details?: { open: boolean; onToggle: () => void; controls?: string }
  /** Optional on-demand thinking toggle shown in the footer when the trace header is hidden. */
  thinking?: { open: boolean; onToggle: () => void; controls?: string }
  /** Shown in a footer row beneath an inline reply rather than beside a bubble: every action is a direct icon button. */
  inline?: boolean
}

/** Compact, fill-free actions beside a message or beneath an inline reply. */
export const MESSAGE_ACTION_STYLE = 'size-7 text-sm text-kumo-subtle hover:text-kumo-default focus-visible:text-kumo-default not-data-disabled:hover:bg-transparent'

// The clipboard is refused without permission and is not there at all on a page that is not served
// securely: either way nothing is copied, which there is no more to say of.
const copy = (text: string) => navigator.clipboard.writeText(text).then(() => true, () => false)

const COPIED_FOR_MS = 1500
const TOOLTIP_DELAY = 150

/**
 * What can be done with a message.
 * - Inline (beneath an assistant reply): every available action is a direct icon button with a tooltip.
 * - Beside a bubble (user messages): a compact More menu holding details, copies, and unread.
 */
export const MessageActions = ({ copyText, developerCopies, onMarkUnread, details, thinking, inline }: MessageActionsProps) => {
  const [copied, setCopied] = useState<'text' | 'id' | 'json'>()
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(resetTimer.current), [])

  const copyDirect = (kind: 'text' | 'id' | 'json', text: string | undefined) => {
    if (text === undefined) return
    void copy(text).then((ok) => {
      if (!ok) return
      clearTimeout(resetTimer.current)
      setCopied(kind)
      resetTimer.current = setTimeout(() => setCopied(undefined), COPIED_FOR_MS)
    })
  }

  if (inline) {
    return (
      <div className="flex items-center gap-0.5">
        {copyText !== undefined && (
          <Tooltip delay={TOOLTIP_DELAY} closeOnClick={false} content={copied === 'text' ? 'Copied' : 'Copy'}>
            <Button
              variant="ghost"
              icon={copied === 'text' ? Tick02Icon : Copy01Icon}
              aria-label={copied === 'text' ? 'Copied' : 'Copy'}
              className={cn(MESSAGE_ACTION_STYLE, copied === 'text' && 'text-kumo-default')}
              onClick={() => copyDirect('text', copyText)}
            />
          </Tooltip>
        )}
        {thinking && (
          <Tooltip delay={TOOLTIP_DELAY} closeOnClick={false} content={thinking.open ? 'Hide thinking' : 'Show thinking'}>
            <Button
              variant="ghost"
              icon={Brain03Icon}
              aria-label={thinking.open ? 'Hide thinking' : 'Show thinking'}
              aria-expanded={thinking.open}
              aria-controls={thinking.controls}
              className={cn(MESSAGE_ACTION_STYLE, thinking.open && 'text-kumo-default')}
              onClick={thinking.onToggle}
            />
          </Tooltip>
        )}
        {details && (
          <Tooltip delay={TOOLTIP_DELAY} closeOnClick={false} content={details.open ? 'Hide details' : 'Show details'}>
            <Button
              variant="ghost"
              icon={InformationCircleIcon}
              aria-label={details.open ? 'Hide details' : 'Show details'}
              aria-expanded={details.open}
              aria-controls={details.controls}
              className={cn(MESSAGE_ACTION_STYLE, details.open && 'text-kumo-default')}
              onClick={details.onToggle}
            />
          </Tooltip>
        )}
        {onMarkUnread && (
          <Tooltip delay={TOOLTIP_DELAY} content="Mark as unread">
            <Button
              variant="ghost"
              icon={NotificationBubbleIcon}
              aria-label="Mark as unread"
              className={MESSAGE_ACTION_STYLE}
              onClick={onMarkUnread}
            />
          </Tooltip>
        )}
        {developerCopies && (
          <>
            <Tooltip delay={TOOLTIP_DELAY} closeOnClick={false} content={copied === 'id' ? 'Copied message ID' : 'Copy message ID'}>
              <Button
                variant="ghost"
                icon={copied === 'id' ? Tick02Icon : HashIcon}
                aria-label={copied === 'id' ? 'Copied message ID' : 'Copy message ID'}
                className={cn(MESSAGE_ACTION_STYLE, copied === 'id' && 'text-kumo-default')}
                onClick={() => copyDirect('id', developerCopies.id)}
              />
            </Tooltip>
            <Tooltip delay={TOOLTIP_DELAY} closeOnClick={false} content={copied === 'json' ? 'Copied raw JSON' : 'Copy raw JSON'}>
              <Button
                variant="ghost"
                icon={copied === 'json' ? Tick02Icon : BracesIcon}
                aria-label={copied === 'json' ? 'Copied raw JSON' : 'Copy raw JSON'}
                className={cn(MESSAGE_ACTION_STYLE, copied === 'json' && 'text-kumo-default')}
                onClick={() => copyDirect('json', developerCopies.json())}
              />
            </Tooltip>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="flex items-center">
      {(copyText !== undefined || developerCopies || onMarkUnread || details) && (
        <DropdownMenu icon={MoreHorizontalIcon} aria-label="More" triggerVariant="ghost" triggerClassName={MESSAGE_ACTION_STYLE}>
          {details && <DropdownMenu.Item icon={InformationCircleIcon} onSelect={details.onToggle}>{details.open ? 'Hide details' : 'Show details'}</DropdownMenu.Item>}
          {copyText !== undefined && <DropdownMenu.Item icon={Copy01Icon} onSelect={() => void copy(copyText)}>Copy</DropdownMenu.Item>}
          {developerCopies && <DropdownMenu.Item icon={HashIcon} onSelect={() => void copy(developerCopies.id)}>Copy message ID</DropdownMenu.Item>}
          {developerCopies && <DropdownMenu.Item icon={BracesIcon} onSelect={() => { const json = developerCopies.json(); if (json !== undefined) void copy(json) }}>Copy raw JSON</DropdownMenu.Item>}
          {onMarkUnread && <DropdownMenu.Item icon={NotificationBubbleIcon} onSelect={onMarkUnread}>Mark as unread</DropdownMenu.Item>}
        </DropdownMenu>
      )}
    </div>
  )
}
