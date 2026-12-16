import { describe, expect, it } from 'vitest'
import { GADGET_ICONS, type GadgetLook } from '@/prefs/preferenceFields'
import { GADGET_ICON_NAMES, gadgetLookOf } from './gadgetLook'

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

  it('draws a picture or a colour this build does not have as one left out', () => {
    const newer = JSON.parse('{"icon":"hologram","color":"yellow"}') as GadgetLook
    expect(gadgetLookOf(newer, 'kanban')).toEqual({ icon: 'kanban', color: 'contrast' })
    expect(gadgetLookOf({ ...newer, icon: 'bug' })).toEqual({ icon: 'bug', color: 'contrast' })
  })
})

describe('the pictures', () => {
  it('are each named once', () => {
    expect(new Set(GADGET_ICONS.map((icon) => GADGET_ICON_NAMES[icon])).size).toBe(GADGET_ICONS.length)
  })
})
