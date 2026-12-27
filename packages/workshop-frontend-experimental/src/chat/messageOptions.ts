import type { ChatMessageOptions } from '@gadgets/workshop-shared/api'

/**
 * What a message carries besides its text, as it is sent (`Overseer.sendChatMessage`): only what
 * it has, with no list that is empty, and nothing at all for a message that is only its text.
 * `focus` is what its sender was looking at, which a skill or command cannot carry.
 */
export const messageOptions = ({ capsules, attachments, formats, focus }: ChatMessageOptions): ChatMessageOptions | undefined => {
  const options: ChatMessageOptions = {}
  if (capsules?.length) options.capsules = capsules
  if (attachments?.length) options.attachments = attachments
  if (formats?.length) options.formats = formats
  if (focus) options.focus = focus
  return capsules?.length || attachments?.length || formats?.length || focus ? options : undefined
}
