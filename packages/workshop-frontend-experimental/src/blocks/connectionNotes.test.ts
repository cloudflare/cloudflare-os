import { describe, expect, it } from 'vitest'
import { changedNotes, suggestWords, type TemplateConnection } from './connectionNotes'

const SHEET: TemplateConnection = { name: 'SHEET', kind: 'service', resource: 'Q3 budget', note: { title: 'Q3 budget', description: '', suggest: false } }
const MODEL: TemplateConnection = { name: 'LLM', kind: 'model', resource: 'Claude Sonnet', note: { title: 'Writer', description: 'Writes the summary', suggest: true } }

describe('changedNotes', () => {
  it('keeps only what was changed, without the space round it', () => {
    expect(changedNotes([SHEET, MODEL], {
      SHEET: { title: ' Budget sheet ', description: ' The sheet it reads the plan from ', suggest: false },
      // Typed in and put back as it was.
      LLM: { title: 'Writer ', description: 'Writes the summary', suggest: true },
    })).toEqual({ SHEET: { title: 'Budget sheet', description: 'The sheet it reads the plan from', suggest: false } })
  })

  it('counts a suggestion switched on or off, and a name cleared', () => {
    expect(changedNotes([SHEET, MODEL], {
      SHEET: { ...SHEET.note, suggest: true },
      LLM: { ...MODEL.note, title: '' },
    })).toEqual({ SHEET: { title: 'Q3 budget', description: '', suggest: true }, LLM: { title: '', description: 'Writes the summary', suggest: true } })
  })

  it('keeps nothing where nothing was touched, or of a connection that is no longer there', () => {
    expect(changedNotes([SHEET], {})).toEqual({})
    expect(changedNotes([SHEET], { GONE: { title: 'Other', description: '', suggest: false } })).toEqual({})
  })
})

describe('suggestWords', () => {
  it('names what is offered to start with, by what the connection reaches', () => {
    expect(suggestWords(SHEET)).toBe('Suggest “Q3 budget” to start with')
    expect(suggestWords({ kind: 'service', resource: ' ' })).toBe('Suggest the one it has now to start with')
    expect(suggestWords({ kind: 'model', resource: '' })).toBe('Suggest this model to start with')
    expect(suggestWords({ kind: 'agent', resource: 'Helper' })).toBe('Suggest the model it runs on')
  })
})
