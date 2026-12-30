import { createContext } from 'react'

/** What the message list lets what is in it ask of the view. */
export type MessageScroll = {
  /**
   * The height of something at `at` has changed by `change`: keeps the reader's place. Where `at` starts
   * above what the reader can see, the view goes with what it pushed, so that stays where it was looked
   * at; where it starts in view, it opens downwards under what opened it.
   */
  keepPlace: (change: number, at: Element) => void
}

/** Outside a message list there is nothing to keep the place of. */
export const MessageScrollContext = createContext<MessageScroll | undefined>(undefined)
