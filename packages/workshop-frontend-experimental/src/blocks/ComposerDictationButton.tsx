import { Loader } from '@cloudflare/kumo'
import { Button } from '@gadgets/ui'
import { Mic01Icon } from '@/components/icons'
import type { DictationStatus } from './dictation'
import './ComposerDictation.css'

// What is said to whoever cannot see the microphone change.
const ANNOUNCEMENTS: Record<DictationStatus, string> = {
  idle: '',
  starting: 'Starting voice typing…',
  downloading: 'Downloading the language pack for voice typing…',
  listening: 'Listening. Stop adds what you said to your message, and Escape discards it.',
  finishing: 'Finishing voice typing…',
}

/**
 * The microphone in a composer: starts and stops dictating into the draft. It is filled, in the
 * colour of something under way, while it listens, and turns while the browser gets ready or
 * finishes. What pressing it does next is its name. Escape on it puts away what was said, as
 * from the draft.
 */
export const ComposerDictationButton = ({ status, disabled, onToggle, onCancel, className = '' }: {
  status: DictationStatus
  disabled: boolean
  onToggle: () => void
  onCancel: () => void
  className?: string
}) => {
  const listening = status === 'listening'
  const label = status === 'idle' ? 'Start voice typing' : status === 'finishing' ? 'Add what you said now' : 'Stop voice typing'
  return (
    <>
      <span role="status" className="sr-only">{ANNOUNCEMENTS[status]}</span>
      <Button
        variant="ghost"
        icon={status === 'idle' || listening
          ? <Mic01Icon weight={listening ? 'fill' : 'regular'} />
          : <span aria-hidden="true" className="flex"><Loader size="sm" /></span>}
        aria-label={label}
        title={label}
        disabled={disabled}
        data-listening={listening || undefined}
        onClick={onToggle}
        onKeyDown={(event) => {
          // Pressing the microphone leaves the focus on it, so Escape discards from here too.
          if (event.key !== 'Escape' || status === 'idle') return
          event.preventDefault()
          onCancel()
        }}
        className={`composer-mic relative text-kumo-subtle not-data-disabled:hover:text-kumo-default data-listening:text-kumo-danger not-data-disabled:data-listening:hover:text-kumo-danger ${className}`}
      />
    </>
  )
}
