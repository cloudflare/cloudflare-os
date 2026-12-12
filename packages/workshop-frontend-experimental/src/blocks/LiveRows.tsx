import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { useReducedMotion } from '@gadgets/ui'

const TRANSITION = { duration: 0.24, ease: [0.25, 0.1, 0.25, 1] } as const
// A row of no height would still be given the list's `gap-2`, so it ends by taking that back.
const GONE = { height: 0, marginTop: '-0.5rem', opacity: 0 }
const SHOWN = { height: 'auto', marginTop: '0rem', opacity: 1 }

/**
 * One row that comes and goes: it opens as it arrives and fades and closes as it leaves, so what is
 * below it moves gradually instead of jumping, as when one takes another's place (the line saying
 * changes were kept, as the question about them goes). One there from the start is just there.
 */
const Row = ({ children }: { children: ReactNode }) => {
  const transition = useReducedMotion() ? { duration: 0 } : TRANSITION
  const leaving = !useIsPresent()
  const [opening, setOpening] = useState(false)
  return (
    // Cut off at the closing edge while it opens or leaves: what spilled out of the row would otherwise
    // still count towards the scrolling height, and the conversation would only catch up, in one
    // jump, when the row was finally gone.
    <motion.div
      initial={GONE}
      animate={SHOWN}
      exit={GONE}
      transition={transition}
      onAnimationStart={() => setOpening(!leaving)}
      onAnimationComplete={() => setOpening(false)}
      className={leaving || opening ? 'overflow-y-clip' : undefined}
    >
      {children}
    </motion.div>
  )
}

/**
 * The rows of a conversation's live output that come and go: a card waiting on the user, a message
 * not read yet, an error. Give each `LiveRows.Row` a key.
 */
const LiveRowsRoot = ({ children }: { children: ReactNode }) => <AnimatePresence initial={false}>{children}</AnimatePresence>

export const LiveRows = Object.assign(LiveRowsRoot, { Row })
