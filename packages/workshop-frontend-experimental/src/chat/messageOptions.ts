import type { ChatMessageOptions } from '@gadgets/workshop-shared/api'

/**
 * What a message carries besides its text, as it is sent (`Overseer.sendChatMessage`): only what
 * it has, with no list that is empty, and nothing at all for a message that is only its text.
 */
export const messageOptions = ({ capsules, attachments, formats }: Pick<ChatMessageOptions, 'capsules' | 'attachments' | 'formats'>): ChatMessageOptions | undefined => {
  const options: ChatMessageOptions = {}
  if (capsules?.length) options.capsules = capsules
  if (attachments?.length) options.attachments = attachments
  if (formats?.length) options.formats = formats
  return capsules?.length || attachments?.length || formats?.length ? options : undefined
}
