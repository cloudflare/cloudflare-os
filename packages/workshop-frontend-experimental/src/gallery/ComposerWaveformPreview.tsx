import { useEffect, useState } from 'react'
import { Slider } from '@cloudflare/kumo'
import { Button } from '@gadgets/ui'
import { ComposerWaveform, WAVEFORM_TUNING, type WaveformTuning } from '@/blocks/ComposerWaveform'

const SLIDERS: { key: keyof WaveformTuning; label: string; min: number; max: number; step: number }[] = [
  { key: 'opacity', label: 'Opacity in dark mode', min: 0, max: 1, step: 0.01 },
  { key: 'lightOpacity', label: 'Opacity in light mode', min: 0, max: 1, step: 0.01 },
  { key: 'pixel', label: 'Pixel size (px)', min: 1, max: 6, step: 1 },
  { key: 'gap', label: 'Gap between pixels (px)', min: 0, max: 4, step: 0.5 },
  { key: 'roundness', label: 'Roundness', min: 0, max: 1, step: 0.05 },
  { key: 'rows', label: 'Rows', min: 2, max: 16, step: 1 },
  { key: 'soft', label: 'Dithered edge', min: 0.05, max: 1.5, step: 0.05 },
  { key: 'idle', label: 'Idle height', min: 0, max: 1, step: 0.01 },
  { key: 'shimmer', label: 'Pixel shimmer', min: 0, max: 1, step: 0.01 },
  { key: 'shimmerSpeed', label: 'Shimmer speed', min: 0, max: 5, step: 0.1 },
  { key: 'fadeUp', label: 'Fade towards the top', min: 0, max: 1, step: 0.01 },
  { key: 'edgeFade', label: 'Fade towards the ends', min: 0, max: 0.5, step: 0.01 },
  { key: 'rise', label: 'Rise', min: 0.02, max: 1, step: 0.01 },
  { key: 'fall', label: 'Fall', min: 0.01, max: 1, step: 0.01 },
]

const WORDS = 'Book a room for the offsite on Tuesday afternoon with a whiteboard and enough seats for twelve'.split(' ')

/**
 * The composer's waveform, always listening, with a slider for each part of how it is drawn: it
 * talks by itself (a word every few hundred milliseconds, as the browser would hear them), or
 * draws the microphone once the page may use it.
 */
export const ComposerWaveformPreview = () => {
  const [tuning, setTuning] = useState(WAVEFORM_TUNING)
  const [talking, setTalking] = useState(true)
  const [heard, setHeard] = useState('')
  // Only opens the microphone once opted in, so opening the gallery never captures audio on its own.
  const [mic, setMic] = useState<'off' | 'asking' | 'on' | 'refused'>('off')
  useEffect(() => {
    if (!talking) return
    let word = 0
    const timer = setInterval(() => {
      word = (word + 1) % (WORDS.length + 4)
      setHeard(WORDS.slice(0, Math.min(word, WORDS.length)).join(' '))
    }, 320)
    return () => clearInterval(timer)
  }, [talking])

  const useMicrophone = async () => {
    setMic('asking')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of stream.getTracks()) track.stop()
      setMic('on')
    } catch {
      setMic('refused')
    }
  }

  return (
    <div className="flex w-full flex-col gap-4">
      <div className="relative flex h-[42px] items-center overflow-clip rounded-[21px] bg-kumo-elevated px-4 text-kumo-subtle ring-1 ring-kumo-line">
        {heard}
        <ComposerWaveform active heard={heard} tuning={tuning} liveMic={mic === 'on'} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" onClick={() => setTalking((was) => !was)}>{talking ? 'Stop talking' : 'Talk'}</Button>
        <Button variant="secondary" disabled={mic === 'asking'} onClick={() => (mic === 'on' ? setMic('off') : void useMicrophone())}>
          {mic === 'on' ? 'Stop microphone' : mic === 'refused' ? 'Microphone refused: try again' : 'Use my microphone'}
        </Button>
        <Button variant="ghost" onClick={() => setTuning(WAVEFORM_TUNING)}>Reset</Button>
      </div>
      <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
        {SLIDERS.map(({ key, label, min, max, step }) => (
          <Slider
            key={key}
            size="sm"
            label={label}
            min={min}
            max={max}
            step={step}
            value={tuning[key]}
            onValueChange={(value) => setTuning((was) => ({ ...was, [key]: typeof value === 'number' ? value : value[0] }))}
          />
        ))}
      </div>
      <pre className="m-0 overflow-x-auto rounded-lg bg-kumo-recessed p-3 text-xs text-kumo-subtle">{JSON.stringify(tuning, null, 2)}</pre>
    </div>
  )
}
