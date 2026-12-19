import { useState } from 'react'
// How the pane beside the page moves (`SplitLayout`), and what moves with it.

/** Dragged shut, a pane is dimmed by this much to say that letting go closes it. */
export const CLOSING_DIM = 0.6
/** The pane coming and going: setting off gently, rather than all at once. */
export const OPENING_TIMING = { type: 'spring', duration: 0.4, bounce: 0 } as const

/**
 * Whether what comes and goes beside the page (`present`) last did so as another page was gone to
 * (`page`, its address), in the same step: that page is then laid out as it is from the first,
 * rather than opening into it, as motion is for what is done on a page, not for going to one.
 */
export const useArrivedWith = (page: string | undefined, present: boolean) => {
  const [step, setStep] = useState({ page, present, arrived: false })
  if (step.page !== page || step.present !== present) {
    const arrived = step.page !== page
    setStep({ page, present, arrived })
    return arrived
  }
  return step.arrived
}
