import { describe, expect, it } from 'vitest'
import type { BlueprintBinding, BlueprintMetadata, BlueprintOutput, BlueprintPublicInfo, BlueprintSource, BlueprintUserSummary, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { narrowList } from '@gadgets/ui'
import { recentlyAdded, templateList, templatesByType } from './templateList'
import { templateHold, templateNeeds, templateSearchText, templatesOf, templateTypes, withServices, type Template } from './templates'

const DOCUMENT: BlueprintOutput = { id: 'document', noun: 'Document', plural: 'Documents', icon: 'fileText' }

const service = (title: string, spawnerOnly?: true): BlueprintBinding =>
  ({ type: 'gatekeeper', title, description: `What it does with ${title}`, gatekeeperName: title.toLowerCase(), typeUrlPattern: '*', spawnerOnly })

const template = (title: string, { output, bindings = {}, day = 1 }: { output?: BlueprintOutput; bindings?: Record<string, BlueprintBinding>; day?: number } = {}): Template => ({
  id: title,
  metadata: {
    title,
    description: `What ${title} is for`,
    author: { type: 'user', id: 'ada@example.com', name: 'Ada Lovelace' },
    created: new Date(2026, 0, day),
    version: 1,
    lastUpdated: new Date(2026, 0, day),
    output,
    bindings,
  },
})

const titles = (templates: Template[]) => templates.map(({ metadata }) => metadata.title)

describe('templates', () => {
  it('needs the services setup asks for, what only its agents are given too, not its models', () => {
    const needs = templateNeeds(template('Triage', {
      bindings: {
        JIRA: service('Jira'),
        MODEL: { type: 'aiModel', title: 'Model', description: '' },
        SLACK: service('Slack', true),
        GITHUB: service('GitHub'),
      },
    }))
    expect(needs.map(({ key, name, description, vendorId }) => ({ key, name, description, vendorId }))).toEqual([
      { key: 'JIRA', name: 'Jira', description: 'What it does with Jira', vendorId: 'jira' },
      { key: 'SLACK', name: 'Slack', description: 'What it does with Slack', vendorId: 'slack' },
      { key: 'GITHUB', name: 'GitHub', description: 'What it does with GitHub', vendorId: 'github' },
    ])
  })

  it('names a service as the deployment does, with what its creator called it said of it', () => {
    const [need] = templateNeeds({ ...template('Budget', { bindings: { SHEET: { ...service('Budget sheet'), description: '' } } }), services: { SHEET: { name: 'Google', logoUrl: '/google.svg' } } })
    expect(need).toMatchObject({ name: 'Google', description: 'Budget sheet', logoUrl: '/google.svg' })
  })

  it('lists each type once, in the order they are first met, with an app for no format', () => {
    const types = templateTypes([template('Notes', { output: DOCUMENT }), template('Dashboard'), template('Retro', { output: DOCUMENT })])
    expect(types.map(({ id }) => id)).toEqual(['document', 'app'])
  })

  it('finds a template by what it makes, who created it and what it needs', () => {
    const text = templateSearchText(template('Triage', { output: DOCUMENT, bindings: { JIRA: service('Jira') } }))
    for (const word of ['Triage', 'Documents', 'Lovelace', 'Jira']) expect(text).toContain(word)
  })
})

describe('templateList', () => {
  const NOTES = template('Notes', { output: DOCUMENT, day: 1 })
  const DASHBOARD = template('Dashboard', { day: 2, bindings: { JIRA: service('Jira') } })
  const RETRO = template('Retro', { output: DOCUMENT, day: 3 })
  const TRIAGE = template('Triage', { day: 4, bindings: { JIRA: service('Jira'), GMAIL: service('Gmail') } })
  const ALL = [NOTES, DASHBOARD, RETRO, TRIAGE]
  const spec = templateList(ALL, new Set(['Retro']))
  const left = (...ids: string[]) => titles(narrowList(ALL, { query: '', searchText: spec.searchText, filters: spec.filters!.filter(({ id }) => ids.includes(id)) }))

  it('puts the latest created first', () => {
    expect(titles(recentlyAdded(ALL))).toEqual(['Triage', 'Retro', 'Dashboard', 'Notes'])
  })

  it('gathers them under what they make, the latest created first, the kind of the latest first', () => {
    expect(templatesByType(ALL).map(({ type, templates }) => [type.plural, titles(templates)])).toEqual([
      ['Apps', ['Triage', 'Dashboard']],
      ['Documents', ['Retro', 'Notes']],
    ])
  })

  it('has a filter for each service needed, by name, as alternatives', () => {
    expect(spec.filters!.filter(({ facet }) => facet === 'needs').map(({ label }) => label)).toEqual(['Gmail', 'Jira'])
    expect(left('needs:Gmail')).toEqual(['Triage'])
    expect(left('needs:Gmail', 'needs:Jira')).toEqual(['Dashboard', 'Triage'])
  })

  it('narrows to the starred, and to those that need nothing connected', () => {
    expect(left('starred')).toEqual(['Retro'])
    expect(left('ready')).toEqual(['Notes', 'Retro'])
    expect(left('ready', 'needs:Jira')).toEqual([])
  })

  it('does not count one as needing nothing connected when only an agent it starts is given a service', () => {
    const digest = template('Digest', { bindings: { MAILBOX: service('Mailbox', true) } })
    const { filters } = templateList([NOTES, digest], new Set())
    expect(filters!.find(({ id }) => id === 'ready')!.test(digest)).toBe(false)
    expect(filters!.map(({ label }) => label)).toContain('Mailbox')
  })
})

const metadata = (title: string, extra: Partial<BlueprintMetadata> = {}): BlueprintMetadata => ({ ...template(title).metadata, ...extra })
const info = (id: string, title: string): BlueprintPublicInfo => ({ id, metadata: metadata(title), screenshotUrl: `/blueprint-screenshot/${id}` })
const summary = (id: string, title: string, source: BlueprintSource, pinned?: true): BlueprintUserSummary =>
  ({ ...info(id, title), title, description: '', source, version: 1, lastUpdated: new Date(2026, 1, 1), pinned })

describe('templatesOf', () => {
  it('says where one the user created was made from, which is where it is released to and deleted from', () => {
    const source: BlueprintSource = { type: 'workspace', workspaceId: 'notes', workspaceTitle: 'Notes' }
    const { templates } = templatesOf({ featured: [], library: [], own: [summary('d', 'Counter', source)], vendors: [] })
    expect(templates.map(({ id, mine, source: from }) => [id, mine, from])).toEqual([['d', true, source]])
  })

  it('lists each blueprint once, however many ways the user has it: the featured as the organization’s, what they created as theirs', () => {
    const { templates, stars } = templatesOf({
      featured: [info('a', 'Tip jar')],
      library: [
        { id: 'a', metadata: metadata('Tip jar'), addedAt: new Date(), uploaded: false, pinned: true },
        { id: 'c', metadata: metadata('Planner', { screenshot: true }), addedAt: new Date(), uploaded: true },
      ],
      own: [
        summary('b', 'Standup', { type: 'deletedWorkspace' }, true),
        // Added, not created: listed from the library, where it is.
        summary('c', 'Planner', { type: 'imported' }),
      ],
      vendors: [],
    })
    expect(templates.map(({ id, organization, mine }) => [id, organization, mine])).toEqual([['a', true, undefined], ['c', undefined, undefined], ['b', undefined, true]])
    expect(templates.find(({ id }) => id === 'c')!.screenshotUrl).toMatch(/^\/blueprint-screenshot\/c\?v=/)
    expect(templates.find(({ id }) => id === 'b')!.metadata.title).toBe('Standup')
    expect(stars).toEqual(['a', 'b'])
  })

  it('says what the viewer has of one that is theirs: its workspace while that is there, else only their account', () => {
    const { templates } = templatesOf({
      featured: [info('a', 'Tip jar')],
      library: [
        { id: 'c', metadata: metadata('Planner'), addedAt: new Date(), uploaded: true },
        { id: 'e', metadata: metadata('Saved'), addedAt: new Date(), uploaded: false },
      ],
      own: [
        summary('b', 'Standup', { type: 'deletedWorkspace' }),
        summary('d', 'Counter', { type: 'workspace', workspaceId: 'notes', workspaceTitle: 'Notes' }),
      ],
      vendors: [],
    })
    expect(templates.map((each) => [each.id, templateHold(each)])).toEqual([
      ['a', undefined],
      ['c', { kind: 'uploaded' }],
      // Saved from someone else's link: theirs, not the viewer's.
      ['e', undefined],
      ['b', { kind: 'orphaned' }],
      ['d', { kind: 'workspace', workspaceId: 'notes' }],
    ])
    // Which is the one to take out of the library again, not to delete.
    expect(templates.flatMap(({ id, saved }) => (saved ? [id] : []))).toEqual(['e'])
  })

  it('names the services its bindings are to as the deployment does', () => {
    const vendors = [{ id: 'jira', description: { displayName: 'Jira Cloud', logo: { url: '/jira.svg' } } }] as unknown as GatekeeperVendorInfo[]
    const { templates: [made] } = templatesOf({ featured: [{ ...info('a', 'Board'), metadata: metadata('Board', { bindings: { JIRA: service('Jira'), OTHER: service('Other') } }) }], library: [], own: [], vendors })
    expect(made.services).toEqual({ JIRA: { name: 'Jira Cloud', logoUrl: '/jira.svg', color: undefined } })
  })

  it('names those of one that is not listed too, as one whose link was shared, logo and all', () => {
    const vendors = [{ id: 'jira', description: { displayName: 'Jira Cloud', logo: { url: '/jira.svg' } } }] as unknown as GatekeeperVendorInfo[]
    const shared = { ...info('s', 'Sprint board'), metadata: metadata('Sprint board', { bindings: { JIRA: service('Jira') } }) }
    expect(templateNeeds(withServices(shared, vendors)).map(({ name, logoUrl }) => [name, logoUrl])).toEqual([['Jira Cloud', '/jira.svg']])
    expect(withServices(shared, [])).toBe(shared)
  })
})
