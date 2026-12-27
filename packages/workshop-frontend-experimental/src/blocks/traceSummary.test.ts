import { describe, expect, it } from 'vitest'
import type { ToolStepEntry } from './ToolStep'
import { traceSummary } from './traceSummary'

type Call = Extract<ToolStepEntry, { type: 'call' }>

const call = (label: string, icon: Call['icon'] = 'file'): Call => ({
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

describe('traceSummary of failed calls and look-alike files', () => {
  const failedCall = (label: string): ToolStepEntry => ({ type: 'call', key: `f:${label}`, icon: 'file', label, sections: [], error: 'File not found' })

  it('says a call failed, rather than that it was done', () => {
    expect(traceSummary([failedCall('Edited src/settings.ts')])).toBe('Edited src/settings.ts · failed')
    expect(traceSummary([call('Read src/layout.tsx'), failedCall('Edited src/settings.ts')])).toBe('Read layout.tsx · 1 step failed')
    expect(traceSummary([failedCall('Edited a.ts'), failedCall('Edited b.ts')])).toBe('2 steps failed')
  })

  it('keeps saying some failed when there is more than it names', () => {
    expect(traceSummary([
      call('Read a.ts'),
      call('Wrote b.ts'),
      call('Ran code', 'terminal'),
      call('Fetched example.com', 'globe'),
      failedCall('Edited c.ts'),
    ])).toBe('Read a.ts, wrote b.ts, and 2 more · 1 step failed')
  })

  it('counts two files that shorten to the same name as two', () => {
    expect(traceSummary([call('Read src/index.ts'), call('Read test/index.ts')])).toBe('Read 2 files')
    expect(traceSummary([call('Read src/index.ts'), call('Read src/index.ts')])).toBe('Read index.ts')
    expect(traceSummary([call('Edited src/index.ts'), call('Edited test/index.ts'), call('Ran code', 'terminal')])).toBe('Edited 2 files and ran code')
  })

  it('counts pages fetched from one site by their URLs', () => {
    const fetched = (url: string): ToolStepEntry => ({ ...call(`Fetched ${new URL(url).host}`, 'globe'), key: url, sections: [{ label: 'URL', text: url }] })
    expect(traceSummary([fetched('https://example.com/one'), fetched('https://example.com/two'), fetched('https://example.org/three')])).toBe('Fetched 3 pages')
    expect(traceSummary([fetched('https://example.com/one'), fetched('https://example.com/one')])).toBe('Fetched example.com')
  })
})
