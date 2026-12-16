import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { useHandler } from '@/hooks/useHandler'
import { Dictation, dictatedWords, localRecognition, type DictationState } from './dictation'

const IDLE: DictationState = { status: 'idle', final: '', interim: '' }
const noSubscription = () => () => {}
const idle = () => IDLE

/** Dictating into a draft, as its composer shows and asks for it. */
export type ComposerDictation = {
  /** Whether this browser can do it with what is said kept on the device. Where it cannot, nothing is offered. */
  supported: boolean
  state: DictationState
  /** It cannot be started or added from for now, as while the draft is being sent. */
  disabled: boolean
  /** The words that wait to be added, as they would be: none while there are none. */
  said: string
  /** There is something of it to show: that it is listening, the words that wait, or what it has to say. */
  shown: boolean
  /** The microphone: starts listening, or stops; pressed again while the browser finishes, it adds what is shown at once. */
  onToggle: () => void
  /** Stops listening and takes the words that are shown, for whoever adds them to the draft. */
  take: () => string
  /** Adds the words that are shown to the draft. */
  onAdd: () => void
  /** Stops listening and puts away the words, and what it had to say. */
  onDiscard: () => void
}

/**
 * Dictation for one composer (`Dictation`), where the browser can do it: what is said waits
 * apart from the draft until it is added, which `onWords` does. It keeps to what the browser has
 * settled on while the draft takes no words (`disabled`), and lets go as the composer goes.
 */
export const useComposerDictation = ({ disabled, onWords }: { disabled: boolean; onWords: (words: string) => void }): ComposerDictation => {
  const add = useHandler(onWords)
  const [dictation] = useState(() => {
    const Recognition = localRecognition()
    return Recognition && new Dictation(Recognition, add)
  })
  const state = useSyncExternalStore(dictation?.subscribe ?? noSubscription, dictation?.getSnapshot ?? idle)
  // Before the draft is drawn as one that takes no words, so that none are heard for it meanwhile.
  useLayoutEffect(() => {
    if (disabled) dictation?.pause()
  }, [dictation, disabled])
  useEffect(() => () => dictation?.discard(), [dictation])

  const said = dictatedWords(state)
  const take = () => dictation?.take() ?? ''
  return {
    supported: dictation !== undefined,
    state,
    disabled,
    said,
    shown: state.status === 'listening' || state.status === 'finishing' || said !== '' || state.notice !== undefined,
    onToggle: () => {
      if (!dictation || disabled) return
      if (state.status === 'listening') dictation.finish()
      else if (state.status === 'finishing') add(take())
      else if (state.status === 'idle') void dictation.start()
      else dictation.pause()
    },
    take,
    onAdd: () => add(take()),
    onDiscard: () => dictation?.discard(),
  }
}
