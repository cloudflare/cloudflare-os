import { describe, expect, it } from 'vitest'
import type { ToolStepEntry } from './ToolStep'
import { traceSummary } from './traceSummary'

const call = (label: string, icon: Extract<ToolStepEntry, { type: 'call' }>['icon'] = 'file'): ToolStepEntry => ({
  type: 'call',
  key: label,
  icon,
  label,
  sections: [],
})

const thought = (text = 'Reasoning.'): ToolStepEntry => ({
  type: 'thinking',
  key: `t:${text}`,
  text,
})

const observation = (label: string): ToolStepEntry => ({
  type: 'observation',
  key: `o:${label}`,
  label,
  description: '',
  fields: [],
})

describe('traceSummary', () => {
  it('names a single step directly', () => {
    expect(traceSummary([call('Ran code', 'terminal')])).toBe('Ran code')
    expect(traceSummary([call('Read src/layout.tsx')])).toBe('Read src/layout.tsx')
    expect(traceSummary([call('Fetched www.cloudflarestatus.com', 'globe')])).toBe('Fetched cloudflarestatus.com')
    expect(traceSummary([thought()])).toBe('Thought')
  })

  it('drops filler thinking steps when concrete actions happened', () => {
    expect(traceSummary([
      call('Read src/layout.tsx'),
      thought(),
      call('Wrote content.md'),
    ])).toBe('Read layout.tsx and wrote content.md')
  })

  it('collapses thinking-only traces to Thought', () => {
    expect(traceSummary([thought('one'), thought('two')])).toBe('Thought')
  })

  it('groups repeated file reads, edits, and code runs naturally', () => {
    expect(traceSummary([
      call('Read src/worker.ts'),
      call('Read src/chart.tsx'),
      call('Edited src/worker.ts', 'edit'),
      call('Ran code', 'terminal'),
      call('Ran code', 'terminal'),
    ])).toBe('Read 2 files, edited worker.ts, and ran code')
  })

  it('names two short files when reading files is the only action', () => {
    expect(traceSummary([
      call('Read src/worker.ts'),
      call('Read src/chart.tsx'),
    ])).toBe('Read worker.ts and chart.tsx')
  })

  it('avoids repeating "read" when combining file reads and resource observations', () => {
    expect(traceSummary([
      call('Read src/layout.tsx'),
      observation('Read Q3 metrics'),
    ])).toBe('Read layout.tsx and checked Q3 metrics')
  })

  it('caps long traces at two leading clauses plus remaining count', () => {
    expect(traceSummary([
      call('Read src/a.ts'),
      call('Searched src', 'search'),
      call('Edited src/a.ts', 'edit'),
      call('Ran code', 'terminal'),
    ])).toBe('Read a.ts, searched src, and 2 more')
  })
})
