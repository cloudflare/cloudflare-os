import { describe, expect, it } from 'vitest'
import { screenshotCrop } from './templateScreenshot'

describe('screenshotCrop', () => {
  it('keeps all of an image that is the picture’s shape', () => {
    expect(screenshotCrop(1920, 1080)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })

  it('leaves out the sides of a wider image, and the top and bottom of a taller one, evenly', () => {
    expect(screenshotCrop(2000, 900)).toEqual({ x: 200, y: 0, width: 1600, height: 900 })
    expect(screenshotCrop(1600, 1200)).toEqual({ x: 0, y: 150, width: 1600, height: 900 })
  })

  it('refuses an image with no size', () => {
    expect(() => screenshotCrop(0, 100)).toThrow('That image has no size.')
  })
})
