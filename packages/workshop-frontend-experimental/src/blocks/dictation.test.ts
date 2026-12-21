import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dictation, DICTATION_READY, dictatedWords, localRecognition, withDictated, type RecognitionConstructor } from './dictation'

type Heard = { text: string; final?: boolean }

// A browser's recognizer that hears what the test says it does. On the device: it keeps `processLocally`.
class FakeRecognition extends EventTarget {
  static made: FakeRecognition[] = []
  static available?: RecognitionConstructor['available']
  static install?: RecognitionConstructor['install']
  continuous = false
  interimResults = false
  lang = ''
  processLocally = false
  calls: string[] = []

  constructor() {
    super()
    FakeRecognition.made.push(this)
  }

  start() {
    this.calls.push('start')
  }

  stop() {
    this.calls.push('stop')
  }

  abort() {
    this.calls.push('abort')
  }

  started() {
    this.dispatchEvent(new Event('start'))
  }

  // Everything heard so far, as a browser gives it each time, with those new since `resultIndex`.
  hears(results: Heard[], resultIndex = 0) {
    this.dispatchEvent(Object.assign(new Event('result'), {
      resultIndex,
      results: results.map(({ text, final = false }) => ({ isFinal: final, 0: { transcript: text } })),
    }))
  }

  ends() {
    this.dispatchEvent(new Event('end'))
  }

  fails(error: string) {
    this.dispatchEvent(Object.assign(new Event('error'), { error }))
  }
}

const dictating = (Recognition: RecognitionConstructor = FakeRecognition, languages = () => ['en-GB', 'en-US']) => {
  const onFinish = vi.fn<(words: string, requested: boolean) => void>()
  const dictation = new Dictation(Recognition, onFinish, languages)
  return { dictation, onFinish, state: () => dictation.getSnapshot(), recognizer: () => FakeRecognition.made.at(-1)! }
}

// Listening, the browser having said it has started.
const listening = async () => {
  const made = dictating()
  await made.dictation.start()
  made.recognizer().started()
  return made
}

afterEach(() => {
  FakeRecognition.made = []
  FakeRecognition.available = undefined
  FakeRecognition.install = undefined
  vi.unstubAllGlobals()
})

describe('Dictation', () => {
  it('shows what is heard as it is heard, and hands it over once the browser has finished', async () => {
    const { dictation, onFinish, state, recognizer } = dictating()
    await dictation.start()
    expect(state().status).toBe('starting')
    expect(recognizer()).toMatchObject({ continuous: true, interimResults: true, processLocally: true, lang: 'en-GB', calls: ['start'] })
    recognizer().started()
    expect(state()).toEqual({ status: 'listening', final: '', interim: '', notice: undefined })
    recognizer().hears([{ text: 'book a room' }])
    expect(state()).toMatchObject({ final: '', interim: 'book a room' })
    recognizer().hears([{ text: 'Book a room', final: true }, { text: ' for Tuesday' }])
    expect(state()).toMatchObject({ final: 'Book a room', interim: ' for Tuesday' })
    dictation.finish()
    expect(state().status).toBe('finishing')
    expect(recognizer().calls).toEqual(['start', 'stop'])
    expect(onFinish).not.toHaveBeenCalled()
    // What it heard last is settled as it finishes.
    recognizer().hears([{ text: 'Book a room', final: true }, { text: ' for Tuesday.', final: true }], 1)
    recognizer().ends()
    expect(onFinish.mock.calls).toEqual([['Book a room for Tuesday.', true]])
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: undefined })
  })

  it('adds only what is newly settled, and takes the guess afresh each time', async () => {
    const { state, recognizer } = await listening()
    recognizer().hears([{ text: 'one', final: true }, { text: ' two three' }])
    recognizer().hears([{ text: 'one', final: true }, { text: ' two', final: true }, { text: ' free' }], 1)
    expect(state()).toMatchObject({ final: 'one two', interim: ' free' })
    // The browser took the guess back.
    recognizer().hears([{ text: 'one', final: true }, { text: ' two', final: true }], 2)
    expect(state()).toMatchObject({ final: 'one two', interim: '' })
  })

  it('joins what is heard with the spacing the recognizer gives it', async () => {
    const { state, recognizer } = await listening()
    recognizer().hears([{ text: ' 你好', final: true }, { text: '世界', final: true }, { text: ' and so on ' , final: true }, { text: 'then' }])
    // A settled piece can end in the space before the guess.
    expect(state()).toMatchObject({ final: '你好世界 and so on ', interim: 'then' })
    expect(dictatedWords(state())).toBe('你好世界 and so on then')
  })

  it('hands over what is shown when it is taken, the guess with it, and hears no more', async () => {
    const { dictation, onFinish, state, recognizer } = await listening()
    recognizer().hears([{ text: 'Book a room', final: true }, { text: ' for Tues' }])
    expect(dictation.take()).toBe('Book a room for Tues')
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: undefined })
    expect(recognizer().calls).toEqual(['start', 'abort'])
    // What it says late reaches nobody.
    recognizer().hears([{ text: 'Book a room for Tuesday', final: true }])
    recognizer().ends()
    expect(state().final).toBe('')
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('takes the words at once while the browser is still finishing', async () => {
    const { dictation, onFinish, recognizer } = await listening()
    recognizer().hears([{ text: 'almost done' }])
    dictation.finish()
    expect(dictation.take()).toBe('almost done')
    recognizer().ends()
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('hands over only the settled words when it stops by itself, and starts afresh after', async () => {
    const { dictation, onFinish, state, recognizer } = await listening()
    recognizer().hears([{ text: 'first thought', final: true }, { text: ' and half a' }])
    // Silence: nobody confirmed the guess.
    recognizer().ends()
    expect(onFinish.mock.calls).toEqual([['first thought', false]])
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: undefined })
    await dictation.start()
    recognizer().started()
    recognizer().hears([{ text: 'second thought', final: true }, { text: ' and' }])
    expect(state()).toMatchObject({ status: 'listening', final: 'second thought', interim: ' and' })
    // The composer no longer taking words.
    dictation.pause()
    expect(onFinish.mock.calls).toEqual([['first thought', false], ['second thought', false]])
    expect(state()).toMatchObject({ status: 'idle', final: '', interim: '' })
  })

  it('hands over nothing where nothing was settled, or when it is let go of', async () => {
    const { dictation, onFinish, recognizer } = await listening()
    recognizer().hears([{ text: 'maybe' }])
    recognizer().ends()
    await dictation.start()
    recognizer().started()
    recognizer().hears([{ text: 'gone', final: true }])
    dictation.discard()
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('says why it stopped, handing over what was settled, and nothing for being stopped from here', async () => {
    const { dictation, onFinish, state, recognizer } = await listening()
    recognizer().hears([{ text: 'so far', final: true }])
    recognizer().fails('not-allowed')
    expect(onFinish.mock.calls).toEqual([['so far', false]])
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: { text: 'Voice typing was blocked. Check the microphone permission in your browser.', problem: true } })
    // Starting again puts that away.
    await dictation.start()
    expect(state().notice).toBeUndefined()
    recognizer().fails('aborted')
    expect(state()).toMatchObject({ status: 'idle', notice: undefined })
    await dictation.start()
    recognizer().fails('no-speech')
    expect(state().notice).toEqual({ text: 'Nothing was heard. Try voice typing again.', problem: true })
    // And so does writing in the draft.
    dictation.clearNotice()
    expect(state().notice).toBeUndefined()
  })

  it('aborts a recognizer that was let go of while the browser was still starting it', async () => {
    const { dictation, state, recognizer } = dictating()
    await dictation.start()
    dictation.discard()
    // Chrome ignores the abort until it has started.
    recognizer().started()
    expect(recognizer().calls).toEqual(['start', 'abort', 'abort'])
    expect(state().status).toBe('idle')
  })

  it('starts one recognizer at a time', async () => {
    const { dictation } = dictating()
    await dictation.start()
    await dictation.start()
    expect(FakeRecognition.made).toHaveLength(1)
  })

  it('never listens with a recognizer that would not keep what is said on the device', async () => {
    // Takes the setting and does not keep it, as a recognizer that only knows the cloud would.
    class Cloud extends FakeRecognition {
      constructor() {
        super()
        Object.defineProperty(this, 'processLocally', { get: () => false, set: () => {} })
      }
    }
    const { dictation, state, recognizer } = dictating(Cloud)
    await dictation.start()
    expect(recognizer().calls).toEqual([])
    expect(state()).toMatchObject({ status: 'idle', notice: { text: 'Voice typing isn’t available. You can still type your message.', problem: true } })
  })

  it('falls back to English (US) when the browser’s language has no pack on the device', async () => {
    FakeRecognition.available = vi.fn<NonNullable<RecognitionConstructor['available']>>(async ({ langs }) => (langs[0] === 'en-US' ? 'available' : 'unavailable'))
    const { dictation, recognizer } = dictating(FakeRecognition, () => ['cy-GB', 'en-US'])
    await dictation.start()
    expect(recognizer()).toMatchObject({ lang: 'en-US', calls: ['start'] })
    expect(FakeRecognition.available).toHaveBeenCalledWith({ langs: ['cy-GB'], processLocally: true })
  })

  it('says so where no language it could use is on the device', async () => {
    FakeRecognition.available = async () => 'unavailable'
    const { dictation, state, recognizer } = dictating()
    await dictation.start()
    expect(recognizer().calls).toEqual([])
    expect(state()).toMatchObject({ status: 'idle', notice: { text: 'Voice typing isn’t available for your language in this browser.', problem: true } })
  })

  it('downloads the language pack it needs, and leaves the microphone off until it is asked for again', async () => {
    let installed!: (went: boolean) => void
    FakeRecognition.available = async () => 'downloadable'
    FakeRecognition.install = vi.fn<NonNullable<RecognitionConstructor['install']>>(() => new Promise<boolean>((resolve) => (installed = resolve)))
    const { dictation, state, recognizer } = dictating()
    const starting = dictation.start()
    await vi.waitFor(() => expect(state().status).toBe('downloading'))
    installed(true)
    await starting
    expect(FakeRecognition.install).toHaveBeenCalledWith({ langs: ['en-GB'], processLocally: true })
    expect(recognizer().calls).toEqual([])
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: { text: DICTATION_READY, problem: false } })

    FakeRecognition.install = async () => false
    await dictation.start()
    expect(state().notice).toEqual({ text: 'Couldn’t download the language pack for voice typing. Try again later.', problem: true })
  })

  it('stops quietly when it is let go of while a language pack downloads', async () => {
    let installed!: (went: boolean) => void
    FakeRecognition.available = async () => 'downloadable'
    FakeRecognition.install = () => new Promise<boolean>((resolve) => (installed = resolve))
    const { dictation, state } = dictating()
    const starting = dictation.start()
    await vi.waitFor(() => expect(state().status).toBe('downloading'))
    dictation.discard()
    installed(true)
    await starting
    expect(state()).toEqual({ status: 'idle', final: '', interim: '', notice: undefined })
  })

  it('says so when the browser will not start it', async () => {
    class Refusing extends FakeRecognition {
      override start() {
        throw new Error('already started')
      }
    }
    const { dictation, state } = dictating(Refusing)
    await dictation.start()
    expect(state()).toMatchObject({ status: 'idle', notice: { text: 'Couldn’t start voice typing. Try again.', problem: true } })
  })
})

describe('localRecognition', () => {
  it('is the browser’s recognizer only where it can be kept on the device', () => {
    class Legacy extends EventTarget {}
    vi.stubGlobal('window', { SpeechRecognition: undefined, webkitSpeechRecognition: Legacy })
    expect(localRecognition()).toBeUndefined()
    class Local extends EventTarget {
      processLocally = false
    }
    Object.defineProperty(Local.prototype, 'processLocally', { value: false, writable: true })
    vi.stubGlobal('window', { webkitSpeechRecognition: Local })
    expect(localRecognition()).toBe(Local)
    vi.stubGlobal('window', {})
    expect(localRecognition()).toBeUndefined()
  })
})

describe('withDictated', () => {
  it('puts what was said after what is written, a space apart where there is none', () => {
    expect(withDictated('', 'hello')).toBe('hello')
    expect(withDictated('Dear all,', 'hello')).toBe('Dear all, hello')
    expect(withDictated('Dear all,\n', 'hello')).toBe('Dear all,\nhello')
    expect(withDictated('Dear all', '')).toBe('Dear all')
  })
})
