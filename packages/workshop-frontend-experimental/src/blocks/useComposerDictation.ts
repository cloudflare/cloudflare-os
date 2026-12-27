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
  /** It is under way: getting ready, listening or finishing, while the draft is written by it. */
  active: boolean
  /** It cannot be started for now, as while the draft is being sent. */
  disabled: boolean
  /** The words heard so far, as they are written in the draft meanwhile: none while there are none. */
  said: string
  /** The microphone: starts listening, or stops; pressed again while the browser finishes, it keeps what is shown at once. */
  onToggle: () => void
  /** Stops listening, keeping what was heard once the browser has finished, as the microphone does. */
  onStop: () => void
  /** Stops listening and gives back the words that are shown, for whoever keeps them in the draft. */
  take: () => string
  /** Puts away what it had to say. */
  clearNotice: () => void
}

/**
 * Dictation for one composer (`Dictation`), where the browser can do it: what is heard is the
 * draft's as it is heard, and the words to keep are handed to `onWords` as it stops. It keeps
 * to what the browser has settled on while the draft takes no words (`disabled`), and lets go as
 * the composer goes.
 */
export const useComposerDictation = ({ disabled, onWords }: { disabled: boolean; onWords: (words: string, requested: boolean) => void }): ComposerDictation => {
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

  const take = () => dictation?.take() ?? ''
  return {
    supported: dictation !== undefined,
    state,
    active: state.status !== 'idle',
    disabled,
    said: dictatedWords(state),
    onToggle: () => {
      if (!dictation || disabled) return
      if (state.status === 'listening') dictation.finish()
      else if (state.status === 'finishing') add(take(), true)
      else if (state.status === 'idle') void dictation.start()
      else dictation.pause()
    },
    onStop: () => {
      if (state.status === 'listening') dictation?.finish()
      else if (state.status !== 'finishing') dictation?.pause()
    },
    take,
    clearNotice: () => dictation?.clearNotice(),
  }
}
