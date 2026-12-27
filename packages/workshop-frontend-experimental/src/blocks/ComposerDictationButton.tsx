import { Loader } from '@cloudflare/kumo'
import { Button } from '@gadgets/ui'
import { Mic01Icon, StopIcon } from '@/components/icons'
import type { DictationStatus } from './dictation'
import './ComposerDictation.css'

// What is said to whoever cannot see the microphone change.
const ANNOUNCEMENTS: Record<DictationStatus, string> = {
  idle: '',
  starting: 'Starting voice typing…',
  downloading: 'Downloading the language pack for voice typing…',
  listening: 'Listening. What you say is typed into your message. Stop, or Escape, when you are done.',
  finishing: 'Finishing voice typing…',
}

/**
 * The microphone in a composer: starts and stops dictating into the draft. While it listens it is
 * the way to stop: the primary button, with a stop square in place of the microphone, as the words
 * coming into the draft and the waveform say it hears. It turns while the browser gets ready or
 * finishes. What pressing it does next is its name. Escape on it stops, as from the draft.
 * `ghost`, it is quiet until pointed at; `secondary`, it has a button's surface.
 */
export const ComposerDictationButton = ({ status, disabled, onToggle, onStop, variant = 'ghost', className = '' }: {
  status: DictationStatus
  disabled: boolean
  onToggle: () => void
  onStop: () => void
  variant?: 'ghost' | 'secondary'
  className?: string
}) => {
  const listening = status === 'listening'
  const label = status === 'idle' ? 'Start voice typing' : status === 'finishing' ? 'Finish voice typing now' : 'Stop voice typing'
  return (
    <>
      <span role="status" className="sr-only">{ANNOUNCEMENTS[status]}</span>
      <Button
        variant={listening ? 'primary' : variant}
        icon={status === 'idle'
          ? <Mic01Icon weight="bold" />
          : listening
            ? <StopIcon weight="fill" />
            : <span aria-hidden="true" className="flex"><Loader size="sm" /></span>}
        aria-label={label}
        title={label}
        disabled={disabled}
        data-dictation-button=""
        data-listening={listening || undefined}
        onClick={onToggle}
        onKeyDown={(event) => {
          // Pressing the microphone leaves the focus on it, so Escape stops from here too.
          if (event.key !== 'Escape' || status === 'idle') return
          event.preventDefault()
          onStop()
        }}
        className={`relative ${variant === 'ghost' && !listening ? 'text-kumo-subtle not-data-disabled:hover:text-kumo-default' : ''} ${className}`}
      />
    </>
  )
}
