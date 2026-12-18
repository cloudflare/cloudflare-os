import { describe, expect, it } from 'vitest'
import { parseWorkpieceTabKey, workpieceTabKey } from './paneTabs'

describe('workpiece tab keys', () => {
  it("give a workpiece's primary view the bare id a URL's `w` names, and other views their own", () => {
    expect(workpieceTabKey(3, 'app', 'gadget')).toBe('3')
    expect(workpieceTabKey(3, 'code', 'gadget')).toBe('3:code')
    expect(workpieceTabKey(4, 'code', 'worktree')).toBe('4')
  })

  it('read back what they name, and nothing for the other tabs', () => {
    expect(parseWorkpieceTabKey('0')).toEqual({ id: 0, view: null })
    expect(parseWorkpieceTabKey('3:commits')).toEqual({ id: 3, view: 'commits' })
    expect(parseWorkpieceTabKey('actions')).toBeNull()
    expect(parseWorkpieceTabKey('3:nope')).toBeNull()
  })
})
