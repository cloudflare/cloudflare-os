import { useEffect, useState } from 'react'
import { Cancel01Icon, Copy01Icon, Tick02Icon } from '@/components/icons'
import { Button } from '@gadgets/ui'

export type CopyValueButtonProps = {
  /** What is shown, and put on the clipboard. */
  value: string
  /** What copying it is, for the button's name: "Copy the chat ID". */
  name: string
  /** What is shown in place of the value, where that is too long to read, as an address is. */
  label?: string
}

// How long the button shows how the copying went.
const SHOWN_FOR = 1500

const STATES = {
  ready: { icon: Copy01Icon, text: undefined },
  copied: { icon: Tick02Icon, text: 'Copied' },
  failed: { icon: Cancel01Icon, text: 'Couldn’t copy' },
}

/** A value, that copies itself when pressed and says for a moment that it did: an ID, for a settings row. */
export const CopyValueButton = ({ value, name, label }: CopyValueButtonProps) => {
  const [state, setState] = useState<keyof typeof STATES>('ready')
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
    }
  }
  const { icon, text } = STATES[state]
  return (
    <Button icon={icon} aria-label={name} title={name} onClick={() => void copy()} className="max-w-full min-w-0">
      <span className="min-w-0 truncate">{text ?? label ?? value}</span>
    </Button>
  )
}
