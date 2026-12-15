import { describe, expect, it } from 'vitest'
import { GADGET_ICONS } from '@/prefs/preferenceFields'
import { GADGET_ICON_NAMES, gadgetLookOf } from './gadgetLook'
import { GADGET_SHAPES } from './gadgetShapes'

describe('gadgetLookOf', () => {
  it('draws a gadget with no look as what it was made as, in the first colour', () => {
    expect(gadgetLookOf(undefined, 'kanban')).toEqual({ icon: 'kanban', color: 'contrast' })
    expect(gadgetLookOf(undefined, 'table')).toEqual({ icon: 'spreadsheet', color: 'contrast' })
    expect(gadgetLookOf(undefined)).toEqual({ icon: 'app', color: 'contrast' })
  })

  it('keeps what a look says, and fills in what it leaves out', () => {
    expect(gadgetLookOf({ icon: 'bug', color: 'red' }, 'kanban')).toEqual({ icon: 'bug', color: 'red' })
    expect(gadgetLookOf({ color: 'teal' }, 'fileText')).toEqual({ icon: 'document', color: 'teal' })
    expect(gadgetLookOf({ icon: 'wallet' })).toEqual({ icon: 'wallet', color: 'contrast' })
  })
})

describe('the pictures', () => {
  it('are each named once, and drawn in one to four layers', () => {
    expect(new Set(GADGET_ICONS.map((icon) => GADGET_ICON_NAMES[icon])).size).toBe(GADGET_ICONS.length)
    for (const icon of GADGET_ICONS) {
      const { layers } = GADGET_SHAPES[icon]
      expect(layers.length).toBeGreaterThan(0)
      expect(layers.length).toBeLessThanOrEqual(4)
    }
  })
})
