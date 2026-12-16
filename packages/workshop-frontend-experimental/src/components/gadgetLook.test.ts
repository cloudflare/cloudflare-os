import { describe, expect, it } from 'vitest'
import { GADGET_ICONS, type GadgetLook } from '@/prefs/preferenceFields'
import { GADGET_ICON_NAMES, gadgetIconName, gadgetLookOf, sameGadgetLook } from './gadgetLook'

const CUSTOM = { paths: ['M4 4H20V20H4Z', 'M8 12H16'] }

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

  it('selects custom only when icon is custom with usable paths, while preserving custom across preset switches', () => {
    expect(gadgetLookOf({ icon: 'custom', color: 'teal', custom: CUSTOM })).toEqual({
      icon: 'custom', color: 'teal', custom: CUSTOM,
    })
    expect(gadgetLookOf({ icon: 'wallet', custom: CUSTOM })).toEqual({
      icon: 'wallet', color: 'contrast', custom: CUSTOM,
    })
    expect(gadgetLookOf({ icon: 'custom' }, 'kanban')).toEqual({ icon: 'kanban', color: 'contrast' })
    expect(gadgetLookOf({ icon: 'custom', custom: { paths: [] } })).toEqual({ icon: 'app', color: 'contrast' })
    expect(gadgetIconName('custom')).toBe('Custom')
  })

  it('compares custom paths and generating state structurally in sameGadgetLook', () => {
    expect(sameGadgetLook({ icon: 'custom', custom: CUSTOM }, { icon: 'custom', custom: { paths: [...CUSTOM.paths] } })).toBe(true)
    expect(sameGadgetLook({ icon: 'custom', custom: CUSTOM }, { icon: 'custom', custom: { paths: ['M4 4H20V20H4Z'] } })).toBe(false)
    expect(sameGadgetLook({ icon: 'kanban', generating: true }, { icon: 'kanban' })).toBe(false)
    expect(gadgetLookOf({ icon: 'kanban', generating: true })).toEqual({ icon: 'kanban', color: 'contrast', generating: true })
    expect(gadgetLookOf({ icon: 'custom', custom: CUSTOM, generating: true })).toEqual({ icon: 'custom', color: 'contrast', custom: CUSTOM })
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
