import { readMotionLevel } from '@gadgets/ui'

/**
 * The clock of Arrival.css, which a row opens on so that what is below moves with what grows in.
 * Keep the two in step.
 */
export const arrival = (): KeyframeAnimationOptions => ({
  duration: 420,
  easing: readMotionLevel() === 'full'
    ? 'linear(0, 0.18 8%, 0.53 18%, 0.79 30%, 0.94 43%, 1.018 60%, 1.012 74%, 1)'
    : 'linear(0, 0.18 8%, 0.53 18%, 0.79 30%, 0.94 43%, 0.99 60%, 1)',
})
