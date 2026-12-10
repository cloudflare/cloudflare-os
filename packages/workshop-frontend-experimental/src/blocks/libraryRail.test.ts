import { describe, expect, it } from 'vitest'
import { fitMiddle, leastRoom } from './LibraryRail'

// Each character as wide as the next.
const measure = (text: string) => text.length * 10

describe('fitMiddle', () => {
  it('leaves a name that fits whole', () => {
    expect(fitMiddle('Tip jar', 70, measure)).toBe('Tip jar')
  })

  it('cuts a name short in its middle, as much kept either side of an ellipsis', () => {
    expect(fitMiddle('my-favourite-image.jpg', 110, measure)).toBe('my-fa…e.jpg')
    // A space beside the ellipsis is left out.
    expect(fitMiddle('Launch checklist', 90, measure)).toBe('Laun…list')
  })

  it('leaves out a name it would cut to less than a couple of characters either side', () => {
    expect(fitMiddle('Workspace automation', 40, measure)).toBe('')
    expect(fitMiddle('Workspace automation', 50, measure)).toBe('Wo…on')
  })
})

describe('leastRoom', () => {
  it('is the room a name is shown in at the least: whole, or a couple of characters either side of its ellipsis', () => {
    expect(leastRoom('Tip', measure)).toBe(30)
    expect(leastRoom('Workspace automation', measure)).toBe(50)
  })
})
