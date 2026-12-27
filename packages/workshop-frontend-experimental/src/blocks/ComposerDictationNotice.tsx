import { useState } from 'react'
import { motion } from 'motion/react'
import { useReducedMotion } from '@gadgets/ui'
import type { DictationState } from './dictation'

const TRANSITION = { duration: 0.18, ease: [0.25, 0.1, 0.25, 1] } as const

/**
 * What dictation has to say for itself, as a line over the draft that opens and closes as the
 * attachment tray does: why it stopped or could not start, in the colour of what went wrong, or
 * that it is ready. What it hears is written in the draft itself, so that is all there is here.
 */
export const ComposerDictationNotice = ({ id, notice }: {
  /** Names what it says, for the draft to be described by. */
  id: string
  notice: DictationState['notice']
}) => {
  // What it said stays written while the line closes.
  const [written, setWritten] = useState(notice)
  if (notice && notice !== written) setWritten(notice)
  const transition = useReducedMotion() ? { duration: 0 } : TRANSITION
  return (
    <motion.div
      initial={false}
      animate={notice ? { opacity: 1, height: 'auto' } : { opacity: 0, height: 0 }}
      transition={transition}
      className="overflow-hidden"
      inert={!notice}
    >
      {/* In line with the draft once it is over the buttons, as `ComposerNote` is. */}
      <p
        id={id}
        role={notice ? (notice.problem ? 'alert' : 'status') : undefined}
        className={`m-0 px-4 pt-3 text-sm ${written?.problem ? 'text-kumo-danger' : 'text-kumo-subtle'}`}
      >
        {written?.text}
      </p>
    </motion.div>
  )
}
