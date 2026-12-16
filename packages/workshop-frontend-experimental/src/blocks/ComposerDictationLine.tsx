import { useLayoutEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Button, useReducedMotion } from '@gadgets/ui'
import { Cancel01Icon, Tick02Icon } from '@/components/icons'
import type { DictationState } from './dictation'

const TRANSITION = { duration: 0.18, ease: [0.25, 0.1, 0.25, 1] } as const

// A button at the end of the line: smaller than a Button, as the line's words are.
const LINE_BUTTON = 'size-7 text-kumo-subtle not-data-disabled:hover:text-kumo-default [&>svg]:size-3.5'

/**
 * What dictation has heard and not yet added to the draft: a line over the draft, which opens and
 * closes as the attachment tray does, with the words the browser has settled on, its latest guess
 * after them, quieter, and the ways to add them or put them away. Apart from the draft, so that
 * the draft, its cursor and what can be undone in it stay the writer's until the words are added.
 * It is also where dictation says what it has to: why it stopped, or that it is ready.
 */
export const ComposerDictationLine = ({ id, shown, state, disabled, onAdd, onDiscard }: {
  /** Names what it says, for the draft to be described by. */
  id: string
  shown: boolean
  state: DictationState
  /** The words cannot be added for now, as while the draft is being sent. */
  disabled: boolean
  onAdd: () => void
  onDiscard: () => void
}) => {
  // What it said stays written while the line closes.
  const [written, setWritten] = useState(state)
  if (shown && state !== written) setWritten(state)
  const { final, interim, notice, status } = shown ? state : written
  const empty = !final && !interim
  const words = useRef<HTMLParagraphElement>(null)
  const transition = useReducedMotion() ? { duration: 0 } : TRANSITION

  // A long dictation scrolls inside the line, with what was said last in view.
  useLayoutEffect(() => {
    if (words.current) words.current.scrollTop = words.current.scrollHeight
  }, [final, interim])

  return (
    <motion.div
      initial={false}
      animate={shown ? { opacity: 1, height: 'auto' } : { opacity: 0, height: 0 }}
      transition={transition}
      className="overflow-hidden"
      inert={!shown}
    >
      <div
        role="group"
        aria-label="Voice typing"
        className="flex items-start gap-1 ps-4 pe-2 pt-2"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          onDiscard()
        }}
      >
        <div id={id} className="flex min-w-0 flex-1 flex-col py-0.5 text-base/6 max-md:text-[16px]/6">
          {(!empty || !notice) && (
            <p ref={words} className="m-0 max-h-18 overflow-y-auto wrap-anywhere text-kumo-default">
              {empty
                ? <span className="text-kumo-subtle">{status === 'finishing' ? 'Finishing…' : 'Listening…'}</span>
                : <>{final}<span className="text-kumo-subtle">{interim}</span></>}
            </p>
          )}
          {notice && <p role={shown ? (notice.problem ? 'alert' : 'status') : undefined} className={`m-0 text-sm ${notice.problem ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>{notice.text}</p>}
        </div>
        {!empty && <Button variant="ghost" icon={<Tick02Icon weight="bold" />} aria-label="Add to message" title="Add to message" disabled={disabled} onClick={onAdd} className={LINE_BUTTON} />}
        <Button
          variant="ghost"
          icon={<Cancel01Icon weight="bold" />}
          aria-label={empty && notice ? 'Dismiss' : 'Discard what you said'}
          title={empty && notice ? 'Dismiss' : 'Discard what you said'}
          onClick={onDiscard}
          className={LINE_BUTTON}
        />
      </div>
    </motion.div>
  )
}
