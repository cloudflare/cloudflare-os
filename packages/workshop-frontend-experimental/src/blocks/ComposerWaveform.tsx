import { useEffect, useRef, type CSSProperties } from 'react'
import { useReducedMotion } from '@gadgets/ui'
import { openMicSignal, type MicSignal } from './micSignal'

/** How the waveform is drawn, which the gallery has sliders for. */
export type WaveformTuning = {
  /** A pixel's side, in CSS pixels. */
  pixel: number
  /** The space between two pixels, and under the lowest, in CSS pixels. */
  gap: number
  /** How round a pixel is, 0 (square) to 1 (a circle). */
  roundness: number
  /** How many pixels tall it is. */
  rows: number
  /** How strongly it is drawn over the composer in dark mode, 0 to 1. */
  opacity: number
  /** And in light mode, a little more, as faint marks on light read as fainter than on dark. */
  lightOpacity: number
  /** How far over its edge a column's pixels thin out, as a share of its height. */
  soft: number
  /** How high what it plays by itself rises at most, as a share of its height. */
  idle: number
  /** How much each pixel's own strength wavers, 0 (not at all) to 1. */
  shimmer: number
  /** How fast it wavers. */
  shimmerSpeed: number
  /** How much fainter its top row is than its bottom one, 0 to 1. */
  fadeUp: number
  /** How much of its width fades out at each end, as a share of it. */
  edgeFade: number
  /** How fast a column rises to what it shows, and falls from it, a frame at a time, 0 to 1. */
  rise: number
  fall: number
}

/** How the composer draws it. */
export const WAVEFORM_TUNING: WaveformTuning = {
  pixel: 2,
  gap: 1.5,
  roundness: 1,
  rows: 6,
  opacity: 0.2,
  lightOpacity: 0.26,
  soft: 0.4,
  idle: 0.45,
  shimmer: 0.5,
  shimmerSpeed: 1,
  fadeUp: 1,
  edgeFade: 0.2,
  rise: 0.5,
  fall: 0.18,
}

// The bands of pitch a voice is in (at 48kHz, about 190Hz each): the lowest in the middle, the
// highest at the ends.
const FIRST_BAND = 1
const LAST_BAND = 36
// How much of the heard energy is left after a frame (60 a second): about half after half a second.
const DECAY = 0.977
// An ordered dither's thresholds (Bayer's, 4 by 4): a pixel is drawn where how much of it there
// should be is past its threshold, so that a share of pixels is drawn evenly spread.
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((rank) => (rank + 0.5) / 16)
// How likely a column is to pick another height to play at by itself in a frame (60 a second):
// about every 0.4s, each at times of its own.
const IDLE_CHANGE = 0.04
// The strengths a pixel is drawn at, so that a frame is a few fills rather than one a pixel.
const LEVELS = 6

// How tall it is, in CSS pixels: the gap is under each row, the lowest too.
const tallestOf = ({ pixel, gap, rows }: WaveformTuning) => rows * (pixel + gap)

// A steady number from 0 to 1 for each pixel, so that each wavers in a time of its own.
const scatter = (column: number, row: number) => {
  const value = Math.sin(column * 12.9898 + row * 78.233) * 43758.5453
  return value - Math.floor(value)
}

/**
 * The sound of what is being said, along the foot of the composer while dictation listens, drawn
 * in pixels a little apart (round ones, as it is tuned), dithered: across all of its width a column of them rises from its edge as
 * loud as a band of pitch is now, the lowest in the middle, thinning out over its top, each pixel
 * wavering in strength, the higher ones fainter and all of them fading out towards its ends. It is the microphone's own where the page may
 * read it without asking (`openMicSignal`); elsewhere, the browser hearing more (`heard`
 * changing) gives it energy, more for more words, which dies away in silence, spread over the
 * bands as a voice is. Under either it plays by itself, each column at a height of its own, picked
 * at random every so often, so that it is plainly listening while nothing is heard. All of it is the one subtle colour. Not drawn where motion is off, as all
 * it does is move.
 */
export const ComposerWaveform = ({ active, heard, tuning = WAVEFORM_TUNING, liveMic = true }: {
  active: boolean
  heard: string
  tuning?: WaveformTuning
  /** Whether to read the microphone directly where the page already has permission. */
  liveMic?: boolean
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const signalRef = useRef<MicSignal>(undefined)
  const energy = useRef(0)
  const off = useReducedMotion()
  // Read a frame at a time, so that changing it does not start it over.
  const tuned = useRef(tuning)
  tuned.current = tuning

  // More heard is a burst of voice.
  const last = useRef(heard)
  useEffect(() => {
    const grew = Math.abs(heard.length - last.current.length)
    last.current = heard
    if (grew > 0) energy.current = Math.min(1, energy.current + 0.5 + 0.05 * Math.min(grew, 10))
  }, [heard])

  useEffect(() => {
    if (!active || off || !liveMic) return
    let stopped = false
    let opened: MicSignal | undefined
    void openMicSignal().then((signal) => {
      if (stopped) signal?.close()
      else {
        opened = signal
        signalRef.current = signal
      }
    })
    return () => {
      stopped = true
      signalRef.current = undefined
      opened?.close()
    }
  }, [active, off, liveMic])

  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!active || off || !canvas || !context) return
    let width = 0
    let sizedFor = ''
    let shown: number[] = []
    let idles: number[] = []
    const size = () => {
      const { pixel, gap, rows } = tuned.current
      const ratio = devicePixelRatio || 1
      width = canvas.clientWidth
      sizedFor = `${pixel}/${gap}/${rows}/${width}`
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(tallestOf(tuned.current) * ratio)
      canvas.style.height = `${tallestOf(tuned.current)}px`
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      const count = Math.max(0, Math.floor((width + gap) / (pixel + gap)))
      shown = Array.from({ length: count }, (_, index) => shown[index] ?? 0)
      idles = Array.from({ length: count }, (_, index) => idles[index] ?? Math.random())
    }
    size()
    const resized = new ResizeObserver(size)
    resized.observe(canvas)

    const bands = new Uint8Array(128)
    const phase = Math.random() * 6
    let frame = 0
    const draw = (now: number) => {
      const { pixel, gap, roundness, rows, soft, idle: playing, shimmer, shimmerSpeed, fadeUp, edgeFade, rise, fall } = tuned.current
      if (sizedFor !== `${pixel}/${gap}/${rows}/${canvas.clientWidth}`) size()
      const tallest = tallestOf(tuned.current)
      const pitch = pixel + gap
      energy.current *= DECAY
      const signal = signalRef.current
      if (signal) signal.read(bands)
      const count = shown.length
      const middle = (count - 1) / 2
      // On whole pixels, so that they stay crisp.
      const left = Math.floor((width - count * pitch + gap) / 2)
      const paths = Array.from({ length: LEVELS }, () => new Path2D())
      for (let index = 0; index < count; index++) {
        const x = index * pitch
        // How far out from the middle, 0 to 1, which is how high a pitch it shows.
        const out = middle > 0 ? Math.abs(index - middle) / middle : 0
        if (Math.random() < IDLE_CHANGE) idles[index] = Math.random()
        const idle = playing * idles[index]!
        const heardNow = signal
          ? (bands[FIRST_BAND + Math.round(out ** 1.3 * (LAST_BAND - FIRST_BAND))] ?? 0) / 255
          // A voice is loudest low down, and wavers band to band.
          : Math.min(1, energy.current * (0.3 + 0.7 * (1 - out) ** 0.8) * (0.7 + 0.3 * Math.sin(now / 110 + x * 0.22 + phase)))
        const target = Math.max(idle, heardNow)
        // Fainter towards its ends, easing out to nothing at them.
        const fromEdge = Math.min(index + 0.5, count - index - 0.5) / Math.max(1, edgeFade * count)
        const edge = fromEdge >= 1 ? 1 : fromEdge * fromEdge * (3 - 2 * fromEdge)
        const was = shown[index]!
        const loud = was + (target - was) * (target > was ? rise : fall)
        shown[index] = loud
        for (let row = 0; row < rows; row++) {
          // Full below its edge, and fewer and fewer pixels over it.
          const there = Math.min(1, (loud * (1 + soft) - (row + 0.5) / rows) / soft)
          if (there <= BAYER[(row % 4) * 4 + (index % 4)]!) continue
          const wavering = 0.5 + 0.5 * Math.sin(now * 0.004 * shimmerSpeed + scatter(index, row) * Math.PI * 2)
          const strength = edge * (1 - fadeUp * (rows > 1 ? row / (rows - 1) : 0)) * (1 - shimmer * wavering)
          const level = Math.min(LEVELS - 1, Math.floor(strength * LEVELS))
          if (level >= 0) paths[level]!.roundRect(left + x, tallest - (row + 1) * pitch, pixel, pixel, (roundness * pixel) / 2)
        }
      }
      context.clearRect(0, 0, width, tallest)
      context.fillStyle = getComputedStyle(canvas).color
      paths.forEach((path, level) => {
        context.globalAlpha = (level + 1) / LEVELS
        context.fill(path)
      })
      context.globalAlpha = 1
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(frame)
      resized.disconnect()
      energy.current = 0
    }
  }, [active, off])

  if (off) return null
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-active={active || undefined}
      style={{ '--waveform-opacity': tuning.opacity, '--waveform-light-opacity': tuning.lightOpacity, height: tallestOf(tuning) } as CSSProperties}
      className="composer-waveform pointer-events-none absolute bottom-0 text-kumo-subtle"
    />
  )
}
