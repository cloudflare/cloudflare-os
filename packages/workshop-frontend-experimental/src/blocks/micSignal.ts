/** What the microphone hears right now, as how loud each band of pitch is, lowest first, 0 to 1. */
export type MicSignal = {
  /** Fills `into` with the bands, as many as it holds. */
  read: (into: Uint8Array<ArrayBuffer>) => void
  /** How many bands there are. */
  bands: number
  close: () => void
}

/**
 * The microphone's sound, to draw: only where the page may use the microphone already (as it does
 * to dictate), so that drawing it never asks, and nothing of it leaves the device, as it is only
 * measured. Undefined where it may not, or the browser cannot.
 */
export const openMicSignal = async (): Promise<MicSignal | undefined> => {
  let stream: MediaStream | undefined
  let audio: AudioContext | undefined
  const release = () => {
    for (const track of stream?.getTracks() ?? []) track.stop()
    void audio?.close()
  }
  try {
    const permission = await navigator.permissions?.query({ name: 'microphone' as PermissionName })
    if (permission?.state !== 'granted' || !navigator.mediaDevices?.getUserMedia) return undefined
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    audio = new AudioContext()
    const analyser = audio.createAnalyser()
    analyser.fftSize = 256
    analyser.minDecibels = -85
    analyser.maxDecibels = -25
    analyser.smoothingTimeConstant = 0.7
    audio.createMediaStreamSource(stream).connect(analyser)
    return {
      read: (into) => analyser.getByteFrequencyData(into),
      bands: analyser.frequencyBinCount,
      close: release,
    }
  } catch {
    release()
    return undefined
  }
}
