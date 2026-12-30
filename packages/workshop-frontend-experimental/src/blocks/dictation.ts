type RecognitionResultEvent = Event & {
  resultIndex: number
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
}

type Recognition = EventTarget & {
  continuous: boolean
  interimResults: boolean
  lang: string
  processLocally: boolean
  start: () => void
  stop: () => void
  abort: () => void
}

type LanguagePackOptions = { langs: string[]; processLocally: true }
type LanguagePackAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable'

/** A browser's speech recognizer, where it has one that can be kept on the device. */
export type RecognitionConstructor = {
  new (): Recognition
  available?: (options: LanguagePackOptions) => Promise<LanguagePackAvailability>
  install?: (options: LanguagePackOptions) => Promise<boolean>
}

/**
 * This browser's speech recognizer, if it has one that works on the device: what is said is the
 * user's, and is not to go to whoever makes the browser. Setting `processLocally` on a recognizer
 * that does not know it would not keep it here, so one without it is no recognizer at all, and
 * there is then nothing to offer.
 */
export const localRecognition = (): RecognitionConstructor | undefined => {
  if (typeof window === 'undefined') return undefined
  const browser = window as Window & { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor }
  return [browser.SpeechRecognition, browser.webkitSpeechRecognition].find((Recognition) => Recognition && 'processLocally' in Recognition.prototype)
}

// The browser's language first, then English (US) for one with no language pack on the device.
const browserLanguages = () => [...new Set([navigator.language, 'en-US'].filter(Boolean))]

const UNAVAILABLE = 'Voice typing isn’t available. You can still type your message.'
const DOWNLOAD_FAILED = 'Couldn’t download the language pack for voice typing. Try again later.'
/** What is said once a language pack is in, as the microphone stays off until it is asked for again. */
export const DICTATION_READY = 'Voice typing is ready. Press the microphone to start.'

// Why recognition stopped, in words: nothing for one that was stopped from here.
const recognitionProblem = (error: string) => {
  switch (error) {
    case 'aborted': return undefined
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Voice typing was blocked. Check the microphone permission in your browser.'
    case 'audio-capture': return 'Voice typing couldn’t reach a microphone.'
    case 'no-speech': return 'Nothing was heard. Try voice typing again.'
    case 'language-not-supported':
    case 'language-unavailable':
      return 'Voice typing needs a language pack your browser has.'
    default: return UNAVAILABLE
  }
}

/** `dictated` after `text`, a space apart unless `text` ends in one, or there is nothing to keep apart. */
export const withDictated = (text: string, dictated: string) => text + (dictated && text && !/\s$/.test(text) ? ' ' : '') + dictated

/**
 * How far dictating has got: not listening (`idle`), getting ready to (`starting`), fetching the
 * language pack it needs first (`downloading`), hearing (`listening`), or stopped and waiting for
 * the browser to say the last of what it heard (`finishing`).
 */
export type DictationStatus = 'idle' | 'starting' | 'downloading' | 'listening' | 'finishing'

/**
 * Dictation as it is shown: how far it has got, the words heard so far (those the browser has
 * settled on, then its latest guess at what it is hearing), and what it has to say for itself,
 * which is a `problem` where it is why it stopped or could not start.
 */
export type DictationState = {
  status: DictationStatus
  final: string
  interim: string
  notice?: { text: string; problem: boolean }
}

/** The words heard so far, as they are written. */
export const dictatedWords = ({ final, interim }: Pick<DictationState, 'final' | 'interim'>) => (final + interim).trim()

type Session = {
  recognition: Recognition
  listeners: AbortController
  started: boolean
  transcript: string
  interim: string
  // Stop was asked for, so the words go to the draft once the browser has finished.
  finishing: boolean
}

const IDLE: DictationState = { status: 'idle', final: '', interim: '' }

const shown = ({ transcript, interim }: Session): Pick<DictationState, 'final' | 'interim'> => {
  // Trimmed only at the start: a settled piece can end in the space before the guess.
  const final = transcript.trimStart()
  return { final, interim: !final || /\s$/.test(final) ? interim.trimStart() : interim }
}

// The words the browser has settled on, without its latest guess, which nobody confirmed.
const settledWords = (session: Session) => shown(session).final.trim()

/**
 * Dictation, as what is heard so far (`getSnapshot`, for whoever writes it where it goes as it is
 * heard), and the words to keep once it stops, which it hands to `onFinish`: stopped from here,
 * once the browser has finished what it heard, all of them; stopped any other way (silence, an
 * error, the composer no longer taking words), only the settled ones, as nobody confirmed the
 * latest guess. Taking them sooner (`take`) hands back what is shown instead. Observable through
 * `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 */
export class Dictation {
  #state = IDLE
  #listeners = new Set<() => void>()
  #active: Session | undefined

  constructor(
    private readonly Recognition: RecognitionConstructor,
    private readonly onFinish: (words: string, requested: boolean) => void,
    private readonly languages: () => string[] = browserLanguages,
  ) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  getSnapshot = () => this.#state

  /** Starts listening, afresh. Nothing while it already is. */
  start = async () => {
    if (this.#active) return
    let recognition: Recognition
    try {
      recognition = new this.Recognition()
      recognition.processLocally = true
      // One that does not keep it means what is said would leave the device.
      if (recognition.processLocally !== true) return this.#set({ status: 'idle', notice: { text: UNAVAILABLE, problem: true } })
    } catch {
      return this.#set({ status: 'idle', notice: { text: UNAVAILABLE, problem: true } })
    }
    const listeners = new AbortController()
    const { signal } = listeners
    const session: Session = { recognition, listeners, started: false, transcript: '', interim: '', finishing: false }
    this.#active = session
    recognition.continuous = true
    recognition.interimResults = true
    // Chrome ignores abort() until recognition has started, so one let go of while it was
    // starting is aborted again once it has.
    recognition.addEventListener('start', () => {
      if (this.#active !== session) recognition.abort()
    }, { once: true })
    recognition.addEventListener('start', () => {
      if (this.#state.status === 'starting') this.#set({ status: 'listening' })
    }, { signal })
    recognition.addEventListener('result', (event) => {
      const { resultIndex, results } = event as RecognitionResultEvent
      const settled: string[] = []
      const guessed: string[] = []
      // Settled results are all there each time: only those new since the last are added, and
      // the guess is made again, as the browser can change or drop any word of it. Each piece
      // has its own leading space where its language uses one, so they join as given.
      for (let index = 0; index < results.length; index++) {
        const result = results[index]!
        if (!result.isFinal) guessed.push(result[0].transcript)
        else if (index >= resultIndex) settled.push(result[0].transcript)
      }
      session.transcript += settled.join('')
      session.interim = guessed.join('')
      this.#set(shown(session))
    }, { signal })
    recognition.addEventListener('end', () => {
      this.#hand(session.finishing ? dictatedWords(shown(session)) : settledWords(session), undefined, session.finishing)
    }, { signal })
    recognition.addEventListener('error', (event) => {
      const problem = recognitionProblem((event as Event & { error: string }).error)
      this.#hand(settledWords(session), problem ? { text: problem, problem: true } : undefined, false)
    }, { signal })

    this.#set({ status: 'starting', final: '', interim: '', notice: undefined })
    const languages = this.languages()
    recognition.lang = languages[0]!
    if (this.Recognition.available) {
      let failure = UNAVAILABLE
      try {
        let availability: LanguagePackAvailability = 'unavailable'
        for (const lang of languages) {
          availability = await this.Recognition.available({ langs: [lang], processLocally: true })
          if (signal.aborted) return
          recognition.lang = lang
          if (availability !== 'unavailable') break
        }
        if (availability === 'unavailable') return this.#stop({ notice: { text: 'Voice typing isn’t available for your language in this browser.', problem: true } })
        if (availability !== 'available') {
          failure = DOWNLOAD_FAILED
          this.#set({ status: 'downloading' })
          // The microphone stays off until it is asked for again, however long the download takes.
          const installed = await this.Recognition.install?.({ langs: [recognition.lang], processLocally: true })
          if (signal.aborted) return
          return this.#stop({ notice: installed ? { text: DICTATION_READY, problem: false } : { text: DOWNLOAD_FAILED, problem: true } })
        }
      } catch {
        if (signal.aborted) return
        return this.#stop({ notice: { text: failure, problem: true } })
      }
    }
    try {
      recognition.start()
      session.started = true
    } catch {
      this.#stop({ notice: { text: 'Couldn’t start voice typing. Try again.', problem: true } })
    }
  }

  /** Asks the browser to finish what it heard: the words are shown until it has, and are then handed over. */
  finish = () => {
    const session = this.#active
    if (!session || this.#state.status !== 'listening') return
    session.finishing = true
    this.#set({ status: 'finishing' })
    session.recognition.stop()
  }

  /** Stops listening, handing over the settled words. */
  pause = () => {
    const session = this.#active
    if (session) this.#hand(settledWords(session), undefined, false)
  }

  /** Stops listening and lets go of the words, and of what it had to say, handing nothing over. */
  discard = () => this.#stop({ final: '', interim: '', notice: undefined })

  /** Stops listening and gives back the words that are shown, rather than handing them over. */
  take = () => {
    const words = dictatedWords(this.#state)
    this.discard()
    return words
  }

  /** Puts away what it had to say, as once the draft is written in. */
  clearNotice = () => {
    if (this.#state.notice) this.#set({ notice: undefined })
  }

  // Stops listening, saying `notice` where there is one, and hands over `words` where there are any.
  #hand(words: string, notice?: DictationState['notice'], requested = false) {
    this.#stop({ final: '', interim: '', ...(notice && { notice }) })
    if (words) this.onFinish(words, requested)
  }

  // Lets go of the recognizer, whose listeners are then gone, so that what it says late does
  // not reach a draft that has moved on.
  #stop(change: Partial<DictationState>) {
    const session = this.#active
    this.#active = undefined
    session?.listeners.abort()
    if (session?.started) session.recognition.abort()
    this.#set({ status: 'idle', ...change })
  }

  #set(change: Partial<DictationState>) {
    this.#state = { ...this.#state, ...change }
    for (const listener of this.#listeners) listener()
  }
}
