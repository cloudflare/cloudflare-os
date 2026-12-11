import { describe, expect, it } from 'vitest'
import { templateFileName } from './templateFile'

describe('templateFileName', () => {
  it('names the file after the template and its version, safe as a file’s name', () => {
    expect(templateFileName('  Weekly team update! ', 7)).toBe('Weekly-team-update-v7.gadget')
    expect(templateFileName('notes/2026: Q3', 1)).toBe('notes-2026-Q3-v1.gadget')
  })

  it('has a name for one whose title leaves nothing', () => {
    expect(templateFileName(' ¿? ', 2)).toBe('blueprint-v2.gadget')
  })
})
