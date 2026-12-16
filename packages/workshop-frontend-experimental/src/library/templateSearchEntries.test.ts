import { describe, expect, it, vi } from 'vitest'
import type { BlueprintOutput, OutputFormatOffer } from '@gadgets/workshop-shared/api'
import { searchMatches } from '@/blocks/searchMatches'
import { formatEntries, templateEntries } from './templateSearchEntries'
import type { Template } from './templates'

const DOCUMENT: BlueprintOutput = { id: 'document', noun: 'Document', plural: 'Documents', icon: 'fileText' }
const SLIDES: BlueprintOutput = { id: 'slides', noun: 'Slides', plural: 'Slides', icon: 'fileText' }
const DASHBOARD: BlueprintOutput = { id: 'dashboard', noun: 'Dashboard', plural: 'Dashboards', icon: 'fileText' }

const formats: OutputFormatOffer[] = [
  { blueprintId: 'bp-document', output: DOCUMENT, description: 'A page of writing', requiresSetup: false },
  { blueprintId: 'bp-slides', output: SLIDES, description: 'A deck', requiresSetup: false },
  { blueprintId: 'bp-dashboard', output: DASHBOARD, description: 'Figures from Jira', requiresSetup: true },
]

const template = (id: string, title: string, extra: Partial<Template> & { output?: BlueprintOutput; author?: string } = {}): Template => {
  const { output, author = 'Ada Lovelace', ...rest } = extra
  return {
    id,
    metadata: {
      title,
      description: `What ${title} is for`,
      author: { type: 'user', id: 'ada@example.com', name: author },
      created: new Date(2026, 0, 1),
      version: 1,
      lastUpdated: new Date(2026, 0, 1),
      output,
      bindings: {},
    },
    ...rest,
  }
}

const templates = [
  template('t1', 'Weekly report', { output: DOCUMENT, organization: true }),
  template('t2', 'Tip jar'),
  template('t3', '  ', { author: 'Grace Hopper' }),
  template('t4', ' Weekly report ', { author: 'Grace Hopper' }),
]

const buildFormats = () => {
  const onStart = vi.fn<(formatId: string) => void>()
  const onOpenTemplate = vi.fn<(templateId: string) => void>()
  return { onStart, onOpenTemplate, entries: formatEntries(formats, onStart, onOpenTemplate) }
}

const buildTemplates = () => {
  const onOpen = vi.fn<(templateId: string) => void>()
  return { onOpen, entries: templateEntries(templates, onOpen) }
}

describe('formatEntries', () => {
  it('has an entry for each format, in the deployment’s order, called what starting one is', () => {
    expect(buildFormats().entries.map(({ title, group }) => [group, title])).toEqual([['New', 'New document'], ['New', 'New slides'], ['New', 'New dashboard']])
  })

  it('is found by new, by the format’s name and by its plural', () => {
    const { entries } = buildFormats()
    expect(searchMatches('new', entries).map(({ title }) => title)).toEqual(['New document', 'New slides', 'New dashboard'])
    expect(searchMatches('doc', entries).map(({ title }) => title)).toEqual(['New document'])
    expect(searchMatches('dashboards', entries).map(({ title }) => title)).toEqual(['New dashboard'])
    expect(searchMatches('new sli', entries).map(({ title }) => title)).toEqual(['New slides'])
    expect(searchMatches('make', entries)).toHaveLength(3)
  })

  it('starts a chat that asks for one that can be asked for by name', async () => {
    const { entries, onStart, onOpenTemplate } = buildFormats()
    await entries[0].onSelect()
    expect(onStart).toHaveBeenCalledExactlyOnceWith('document')
    expect(onOpenTemplate).not.toHaveBeenCalled()
  })

  it('goes to the template of one that has something to set up first, and says so', async () => {
    const { entries, onStart, onOpenTemplate } = buildFormats()
    expect(entries.map(({ detail }) => detail)).toEqual([undefined, undefined, 'Set up first'])
    await entries[2].onSelect()
    expect(onOpenTemplate).toHaveBeenCalledExactlyOnceWith('bp-dashboard')
    expect(onStart).not.toHaveBeenCalled()
  })

  it('tells apart two formats that make the same thing', () => {
    const twice = formatEntries([formats[0], { ...formats[0], blueprintId: 'bp-other' }], () => {}, () => {})
    expect(new Set(twice.map(({ key }) => key)).size).toBe(2)
  })

  it('offers nothing until the formats are read', () => {
    expect(formatEntries([], () => {}, () => {})).toEqual([])
  })
})

describe('templateEntries', () => {
  it('has an entry for each template with a name, in the order given, with who it is by at its end', () => {
    expect(buildTemplates().entries.map(({ group, title, detail }) => [group, title, detail])).toEqual([
      ['Blueprints', 'Weekly report', 'Your organization'],
      ['Blueprints', 'Tip jar', 'Ada Lovelace'],
      ['Blueprints', 'Weekly report', 'Grace Hopper'],
    ])
  })

  it('tells apart templates that share a name', () => {
    const keys = buildTemplates().entries.map(({ key }) => key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('is found by its name and by what it makes, an app where it does not say', () => {
    const { entries } = buildTemplates()
    expect(searchMatches('weekly', entries).map(({ detail }) => detail)).toEqual(['Your organization', 'Grace Hopper'])
    expect(searchMatches('document', entries).map(({ title }) => title)).toEqual(['Weekly report'])
    expect(searchMatches('app', entries).map(({ title }) => title)).toEqual(['Tip jar', 'Weekly report'])
    // Not by what it is for, which would find too much.
    expect(searchMatches('what', entries)).toEqual([])
  })

  it('hands the id of the template chosen to be opened', async () => {
    const { entries, onOpen } = buildTemplates()
    await entries[2].onSelect()
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('t4')
  })
})
