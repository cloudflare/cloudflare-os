import { describe, expect, it } from 'vitest'
import { toolStatus } from './statusWords'

describe('toolStatus', () => {
  it('names what is being made when a gadget is created', () => {
    expect(toolStatus('createGadget', 'Document')).toBe('Creating your document')
    expect(toolStatus('createGadget')).toBe('Creating your gadget')
  })

  it('says nothing technical for a call it has no words for', () => {
    expect(toolStatus(undefined)).toBe('Working on it')
    expect(toolStatus('aToolNewerThanThisBuild' as never)).toBe('Working on it')
  })

  it('never shows a file, as the work log does', () => {
    for (const name of ['readFile', 'writeFile', 'editFile', 'grep'] as const) expect(toolStatus(name)).not.toMatch(/file|\.\w+$/i)
  })

  it('surfaces the leading // intent of executeCode once its first line has streamed', () => {
    expect(toolStatus('executeCode', undefined, '// Add paragraph to doc\nexport default async () => {}')).toBe('Add paragraph to doc')
    expect(toolStatus('executeCode', undefined, '// Add paragraph')).toBe('Running code')
    expect(toolStatus('executeCode', undefined, '// api_key=sk-ant-12345678901234567890\nexport default 1')).toBe('Running code')
    expect(toolStatus('executeCode')).toBe('Running code')
  })
})
