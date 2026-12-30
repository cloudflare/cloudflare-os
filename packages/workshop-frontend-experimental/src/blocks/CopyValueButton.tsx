import { useEffect, useState } from 'react'
import { Cancel01Icon, Copy01Icon, Tick02Icon } from '@/components/icons'
import { Button, TextField } from '@gadgets/ui'

export type CopyValueButtonProps = {
  /** What is shown, and put on the clipboard. */
  value: string
  /** What copying it is, for the button's name: "Copy the chat ID". */
  name: string
  /** What is shown in place of the value, where that is too long to read, as an address is. */
  label?: string
  /** Not to be copied for now, as while whether it is still the one to send is being read. */
  disabled?: boolean
}

// How long the button shows how the copying went.
const SHOWN_FOR = 1500

const STATES = {
  ready: { icon: Copy01Icon, text: undefined },
  copied: { icon: Tick02Icon, text: 'Copied' },
  failed: { icon: Cancel01Icon, text: 'Couldn’t copy' },
}

/**
 * A value, that copies itself when pressed and says for a moment that it did: an ID, for a
 * settings row. One shown under a `label` is written out beside the button where it could not
 * be copied, as the label does not say it.
 */
export const CopyValueButton = ({ value, name, label, disabled }: CopyValueButtonProps) => {
  const [state, setState] = useState<keyof typeof STATES>('ready')
  // The value could not be copied, and is not what the button shows: it is shown beside it from
  // then on, to be selected and copied by hand.
  const [revealed, setRevealed] = useState(false)
  useEffect(() => {
    if (state === 'ready') return
    const timer = setTimeout(() => setState('ready'), SHOWN_FOR)
    return () => clearTimeout(timer)
  }, [state])
  const copy = async () => {
    try {
      // Refused without permission, and missing on a page not served securely.
      await navigator.clipboard.writeText(value)
      setState('copied')
    } catch {
      setState('failed')
      setRevealed(label !== undefined)
    }
  }
  const { icon, text } = STATES[state]
  return (
    <>
      <Button icon={icon} aria-label={name} title={name} disabled={disabled} onClick={() => void copy()} className="max-w-full min-w-0">
        <span className="min-w-0 truncate">{text ?? label ?? value}</span>
      </Button>
      {/* Mounted before anything fails, so that the failure is announced as it happens. */}
      {label !== undefined && (
        <span role="status" className="sr-only">{revealed ? 'Couldn’t copy it. It is in the field after this button, to select and copy.' : ''}</span>
      )}
      {/* A field, which the keyboard reaches and selects from as a pointer does. Not while it is not to be copied. */}
      {revealed && !disabled && (
        <TextField readOnly aria-label={`${name}: what could not be copied`} value={value} onValueChange={() => {}} onFocus={(event) => event.currentTarget.select()} className="font-mono" />
      )}
    </>
  )
}
