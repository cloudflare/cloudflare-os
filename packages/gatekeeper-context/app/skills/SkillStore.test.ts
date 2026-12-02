import { parse as parseYaml } from 'yaml'
import { describe, expect, it } from 'vitest'
import { MemorySkillsBackend } from './MemorySkillsBackend'
import { MANIFEST } from './skillFiles'
import { SkillStore, UNTAGGED } from './SkillStore'
import { prepareSkillUploads } from './skillUpload'

const NOW = new Date(2026, 10, 17, 12)

/** A store over an empty Context Library, and the skill it is given to start with, read whole. */
const made = async () => {
  const backend = new MemorySkillsBackend(() => NOW)
  const store = new SkillStore(backend)
  await store.reload()
  let id = await store.add({ name: 'Weekly report', description: 'How the team writes it.', newCollection: 'Reports' })
  await store.open(id)
  return {
    store,
    backend,
    id: () => id,
    moved: (next: string) => (id = next),
    skill: () => store.get(id)!,
    manifest: () => store.get(id)!.files!.find(({ path }) => path === MANIFEST)!.body,
  }
}
const skillFiles = (name: string) => [{ path: `${name}/SKILL.md`, contentType: 'text/markdown', body: `---\nname: ${name}\ndescription: About ${name}.\n---\n` }]
const metadata = (body: string) => parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(body)![1])

describe('SkillStore', () => {
  it('adds a skill with a SKILL.md that says what it is, under a name in lowercase with hyphens, in a collection made for it', async () => {
    const { skill, manifest, id } = await made()
    expect(skill()).toMatchObject({ name: 'Weekly report', description: 'How the team writes it.', tag: 'Reports', source: { kind: 'mine' }, updated: NOW })
    expect(skill().files!.map(({ path }) => path)).toEqual([MANIFEST])
    expect(id()).toMatch(/\/weekly-report\/SKILL\.md$/)
    expect(metadata(manifest())).toEqual({ name: 'weekly-report', description: 'How the team writes it.' })
    expect(manifest()).toContain('# Weekly report')
  })

  it('makes a private collection for a skill added to a new one, even where one of the user’s own, shared, is called the same', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const team = backend.seed({ title: 'Team', source: 'private', membership: { role: 'owner', shared: true } }, [])
    const store = new SkillStore(backend)
    await store.reload()
    const id = await store.add({ name: 'Checklist', description: 'What to check.', newCollection: 'Team' })
    const { collectionId } = store.get(id)!
    expect(collectionId).not.toBe(team)
    expect(store.collection(collectionId)).toMatchObject({ title: 'Team', shared: false, source: { kind: 'mine' } })
    expect(await backend.listContextDocuments(team)).toEqual([])
  })

  it('keeps a skill given no collection out of a shared My skills, in a private one made for it', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const shared = backend.seed({ title: UNTAGGED, source: 'private', membership: { role: 'owner', shared: true } }, [])
    const store = new SkillStore(backend)
    await store.reload()
    const id = await store.add({ name: 'Checklist', description: 'What to check.' })
    const { collectionId } = store.get(id)!
    expect(collectionId).not.toBe(shared)
    expect(store.collection(collectionId)).toMatchObject({ title: UNTAGGED, shared: false })
    expect(await backend.listContextDocuments(shared)).toEqual([])
  })

  it('renames and describes a skill in its SKILL.md too, keeping its instructions, however often', async () => {
    const { store, id, moved, skill, manifest } = await made()
    await store.saveFile(id(), MANIFEST, '---\nname: weekly-report\ndescription: How the team writes it.\nlicense: MIT\n---\n\nStart with the numbers.\n')
    moved(await store.rename(id(), 'Monthly report'))
    await store.open(id())
    await store.describe(id(), 'How it is written each month.')
    moved(await store.rename(id(), 'Monthly Report'))
    expect(skill()).toMatchObject({ name: 'Monthly Report', description: 'How it is written each month.' })
    expect(id()).toMatch(/\/monthly-report\/SKILL\.md$/)
    expect(metadata(manifest())).toEqual({ name: 'monthly-report', description: 'How it is written each month.', license: 'MIT' })
    expect(manifest().endsWith('\n---\n\nStart with the numbers.\n')).toBe(true)
  })

  it('does not call a skill something no name can be made of', async () => {
    const { store, id, skill } = await made()
    await expect(store.rename(id(), '???')).rejects.toThrow(/letters or numbers/)
    await expect(store.rename(id(), 'a'.repeat(65))).rejects.toThrow(/64 characters/)
    expect(SkillStore.canBeCalled('???')).toBe(false)
    expect(skill().name).toBe('Weekly report')
  })

  it('goes by what is written in SKILL.md for what the skill is called and is for', async () => {
    const { store, backend, id, skill } = await made()
    // As someone else, or the Context Library's own app, could have written it.
    const [collectionId, ...path] = id().split('/')
    await backend.putContextDocument(collectionId, path.join('/'), { description: '', body: '---\nname: status-update\ndescription: What to send on Fridays.\n---\n\nBody' })
    await store.reload()
    expect(skill()).toMatchObject({ name: 'Status Update', description: 'What to send on Fridays.' })
  })

  it('keeps the title it has while SKILL.md still names it the same', async () => {
    const { store, id, skill } = await made()
    await store.saveFile(id(), MANIFEST, '---\nname: weekly-report\ndescription: Another line about it.\n---\n\nBody')
    expect(skill()).toMatchObject({ name: 'Weekly report', description: 'Another line about it.' })
  })

  it('keeps a skill whose SKILL.md no longer says what it must, with why, so that it can be put right', async () => {
    const { store, id, skill } = await made()
    await store.putFiles(id(), [{ path: 'checklist.md', contentType: 'text/markdown', body: 'Two' }])
    await store.saveFile(id(), MANIFEST, 'No frontmatter at all.')
    expect(skill()).toMatchObject({ name: 'Weekly report', problem: 'Skill frontmatter is invalid.' })
    expect(skill().files!.map(({ path }) => path)).toEqual([MANIFEST, 'checklist.md'])
    await store.saveFile(id(), MANIFEST, '---\nname: weekly-report\ndescription: Fixed.\n---\n\nBody')
    expect(skill()).toMatchObject({ description: 'Fixed.', problem: undefined })
  })

  it('reads a skill of more files than the Workshop lets an app have waiting, a few at a time', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const collectionId = backend.seed({ title: 'Big', source: 'private', membership: { role: 'owner', shared: false } }, [
      ...skillFiles('big'),
      ...Array.from({ length: 128 }, (_, index) => ({ path: `big/file-${String(index).padStart(3, '0')}.md`, contentType: 'text/markdown', body: `File ${index}` })),
    ])
    // As the Workshop's limit on an app's calls refuses them past 128 waiting at once.
    let waiting = 0
    let most = 0
    const read = backend.getContextDocument
    backend.getContextDocument = async (...args) => {
      if (waiting >= 128) throw new Error('Too many calls waiting.')
      waiting += 1
      most = Math.max(most, waiting)
      try {
        // Still waiting while the rest of a burst is asked for.
        await Promise.resolve()
        return await read(...args)
      } finally {
        waiting -= 1
      }
    }
    const store = new SkillStore(backend)
    await store.reload()
    const id = `${collectionId}/big/${MANIFEST}`
    await store.open(id)
    expect(store.get(id)!.files).toHaveLength(129)
    expect(most).toBeLessThanOrEqual(16)
  })

  it('puts files in a skill, SKILL.md first and the rest by path, each in place of one at its path', async () => {
    const { store, id, skill } = await made()
    await store.putFiles(id(), [
      { path: 'templates/report.md', contentType: 'text/markdown', body: 'One' },
      { path: 'checklist.md', contentType: 'text/markdown', body: 'Two' },
    ])
    await store.putFiles(id(), [{ path: 'checklist.md', contentType: 'text/markdown', body: 'Three' }])
    expect(skill().files!.map(({ path, body }) => [path, path === MANIFEST ? '' : body])).toEqual([[MANIFEST, ''], ['checklist.md', 'Three'], ['templates/report.md', 'One']])
  })

  it('takes a file out of a skill, but not its SKILL.md', async () => {
    const { store, id, skill } = await made()
    await store.putFiles(id(), [{ path: 'checklist.md', contentType: 'text/markdown', body: 'Two' }])
    await store.removeFile(id(), 'checklist.md')
    await store.removeFile(id(), MANIFEST)
    expect(skill().files!.map(({ path }) => path)).toEqual([MANIFEST])
  })

  it('makes skills of uploaded files, each with what came with it, named from what it was called where it does not say', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const store = new SkillStore(backend)
    await store.reload()
    const ids = await store.addUploads(
      prepareSkillUploads([
        { path: 'incident-kit/SKILL.md', contentType: 'text/markdown', body: '---\nname: incident-write-up\ndescription: The review template.\n---\n\nSteps' },
        { path: 'incident-kit/assets/checklist.md', contentType: 'text/markdown', body: 'Checks' },
      ]).concat(prepareSkillUploads([{ path: 'deployment-check.md', contentType: 'text/markdown', body: '# Deployment check' }])),
    )
    await Promise.all(ids.map((id) => store.open(id)))
    const [kit, check] = ids.map((id) => store.get(id)!)
    expect(kit).toMatchObject({ name: 'Incident Write Up', description: 'The review template.', tag: undefined })
    expect(kit.files!.map(({ path }) => path)).toEqual([MANIFEST, 'assets/checklist.md'])
    expect(check).toMatchObject({ name: 'Deployment Check', description: 'Instructions for deployment check.' })
    expect(metadata(check.files![0].body)).toEqual({ name: 'deployment-check', description: 'Instructions for deployment check.' })
  })

  it('files a skill under another tag by moving it, files and all, to that collection, and untagged to the user’s own', async () => {
    const { store, id, moved, skill } = await made()
    await store.putFiles(id(), [{ path: 'checklist.md', contentType: 'text/markdown', body: 'Two' }])
    const before = id()
    moved(await store.setTag(id(), ' Status '))
    expect(id()).not.toBe(before)
    expect(store.get(before)).toBeUndefined()
    await store.open(id())
    expect(skill()).toMatchObject({ name: 'Weekly report', tag: 'Status' })
    expect(skill().files!.map(({ path }) => path)).toEqual([MANIFEST, 'checklist.md'])
    moved(await store.setTag(id(), ' '))
    expect(skill().tag).toBeUndefined()
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', skills: [{ name: 'Weekly report' }] })
  })

  it('files a skill in a folder under another tag at the top of that collection, which has none of its folders', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const from = backend.seed({ title: 'Team', source: 'private', membership: { role: 'owner', shared: false } }, [
      { path: `team/checklist/${MANIFEST}`, contentType: 'text/markdown', body: '---\nname: checklist\ndescription: What to check.\n---\n' },
      { path: 'team/checklist/notes.md', contentType: 'text/markdown', body: 'Notes' },
    ])
    const store = new SkillStore(backend)
    await store.reload()
    const moved = await store.setTag(`${from}/team/checklist/${MANIFEST}`, 'Elsewhere')
    expect(moved).toMatch(/^collection-\d+\/checklist\/SKILL\.md$/)
    expect(store.get(moved)).toMatchObject({ name: 'Checklist', tag: 'Elsewhere' })
    await store.open(moved)
    expect(store.get(moved)!.files!.map(({ path }) => path)).toEqual([MANIFEST, 'notes.md'])
  })

  it('lists whose each skill is, by the collection it is in', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    backend.seed({ title: UNTAGGED, source: 'private', membership: { role: 'owner', shared: false } }, skillFiles('mine'))
    backend.seed({ title: 'Team', source: 'private', membership: { role: 'viewer', shared: true } }, skillFiles('theirs'), 'Grace Hopper')
    backend.seed({ title: 'Company', source: 'public' }, skillFiles('everyones'))
    const store = new SkillStore(backend)
    await store.reload()
    expect(store.skills.map(({ name, tag, source }) => [name, tag, source])).toEqual([
      ['Mine', undefined, { kind: 'mine' }],
      ['Theirs', 'Team', { kind: 'shared', by: 'Grace Hopper' }],
      ['Everyones', 'Company', { kind: 'organization' }],
    ])
  })

  it('lists the collections, the user’s own first and My skills ahead of them, with who has each and what the user may do', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    backend.seed({ title: 'Team', source: 'private', membership: { role: 'editor', shared: true } }, skillFiles('theirs'), 'Grace Hopper')
    backend.seed({ title: 'Company', source: 'public' }, skillFiles('everyones'))
    backend.seed({ title: 'Reports', source: 'private', membership: { role: 'owner', shared: false } }, [])
    backend.seed({ title: UNTAGGED, source: 'private', membership: { role: 'owner', shared: false } }, skillFiles('mine'))
    const store = new SkillStore(backend)
    await store.reload()
    expect(store.collections.map(({ title, source, untagged, skillCount, permissions }) => [title, source.kind, untagged, skillCount, permissions.canDelete])).toEqual([
      [UNTAGGED, 'mine', true, 1, true],
      ['Reports', 'mine', false, 0, true],
      ['Team', 'shared', false, 1, false],
      ['Company', 'organization', false, 1, false],
    ])
    // Shared with them to edit, a skill can be changed; the organization's only read.
    expect(store.skills.map(({ name, editable }) => [name, editable])).toEqual([['Theirs', true], ['Everyones', false], ['Mine', true]])
  })

  it('makes, renames, describes and deletes a collection, with the skills in it, which are filed under its name', async () => {
    const { store, id, skill } = await made()
    const collectionId = await store.addCollection('  Design  ', ' How we draw. ')
    expect(store.collection(collectionId)).toMatchObject({ title: 'Design', description: 'How we draw.', skillCount: 0, source: { kind: 'mine' } })
    await expect(store.addCollection(' ', '')).rejects.toThrow(/needs a name/)
    const added = await store.add({ name: 'Logo rules', description: 'Where the logo goes.', collectionId })
    expect(store.get(added)).toMatchObject({ tag: 'Design', collectionId })
    await store.updateCollection(collectionId, { title: 'Brand' })
    expect(store.get(added)!.tag).toBe('Brand')
    await store.removeCollection(collectionId)
    expect(store.get(added)).toBeUndefined()
    expect(store.collection(collectionId)).toBeUndefined()
    expect(skill().id).toBe(id())
  })

  it('shares a collection by the ticket the Workshop’s person picker gives for someone, and says it is shared until nobody else has it', async () => {
    const { store, skill } = await made()
    const { collectionId } = skill()
    await store.share(collectionId, 'ticket:grace', 'viewer')
    expect(store.collection(collectionId)!.shared).toBe(true)
    expect((await store.sharing(collectionId)).members).toContainEqual(expect.objectContaining({ memberId: 'grace', role: 'viewer', displayName: 'grace' }))
    await store.setMemberRole(collectionId, 'grace', 'editor')
    expect((await store.sharing(collectionId)).members.find(({ memberId }) => memberId === 'grace')!.role).toBe('editor')
    await store.removeMember(collectionId, 'grace')
    expect(store.collection(collectionId)!.shared).toBe(false)
    await store.setEveryoneCanView(collectionId, true)
    expect(store.collection(collectionId)!.shared).toBe(true)
  })

  it('leaves a collection shared with it, which takes its skills out of the list', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const team = backend.seed({ title: 'Team', source: 'private', membership: { role: 'viewer', shared: true } }, skillFiles('theirs'), 'Grace Hopper')
    const store = new SkillStore(backend)
    await store.reload()
    expect(store.collection(team)!.permissions).toMatchObject({ canEdit: false, canShare: false })
    await store.leaveCollection(team)
    expect(store.collections).toEqual([])
    expect(store.skills).toEqual([])
  })

  it('tells whoever listens of a change, with another list, and removes a skill', async () => {
    const { store, id } = await made()
    const before = store.getSnapshot()
    let told = 0
    const stop = store.subscribe(() => (told += 1))
    store.setAutoUse(id(), false)
    expect(told).toBe(1)
    expect(store.getSnapshot()).not.toBe(before)
    stop()
    await store.remove(id())
    expect(told).toBe(1)
    expect(store.skills).toEqual([])
  })
})

describe('MemorySkillsBackend.moveContextSkillToCollection', () => {
  const owned = { source: 'private', membership: { role: 'owner', shared: false } } as const
  const file = (path: string, body = 'Text.') => ({ path, contentType: 'text/markdown', body })
  const manifestOf = (name: string) => `---\nname: ${name}\ndescription: About ${name}.\n---\n`
  const paths = async (backend: MemorySkillsBackend, id: string) => (await backend.listContextDocuments(id)).map(({ path }) => path).toSorted()

  it('moves a top-level skill with its supporting files and folders, but not a skill inside it', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const from = backend.seed({ ...owned, title: 'From' }, [
      file(MANIFEST, manifestOf('weekly')), file('reference.md'), file('scripts/run.md'),
      file('other/SKILL.md', manifestOf('other')), file('other/notes.md'),
    ])
    const to = backend.seed({ ...owned, title: 'To' }, [])
    expect(await backend.moveContextSkillToCollection(from, MANIFEST, to, '')).toBe('weekly/SKILL.md')
    expect(await paths(backend, to)).toEqual(['weekly/SKILL.md', 'weekly/reference.md', 'weekly/scripts/run.md'])
    expect(await paths(backend, from)).toEqual(['other/SKILL.md', 'other/notes.md'])
  })

  it('leaves a skill nested in the moved one at the source', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const from = backend.seed({ ...owned, title: 'From' }, [
      file('weekly/SKILL.md', manifestOf('weekly')), file('weekly/notes.md'),
      file('weekly/internal/SKILL.md', manifestOf('internal')), file('weekly/internal/notes.md'),
    ])
    const to = backend.seed({ ...owned, title: 'To' }, [])
    await backend.moveContextSkillToCollection(from, 'weekly/SKILL.md', to, '')
    expect(await paths(backend, to)).toEqual(['weekly/SKILL.md', 'weekly/notes.md'])
    expect(await paths(backend, from)).toEqual(['weekly/internal/SKILL.md', 'weekly/internal/notes.md'])
  })
})

describe('SkillStore over collections it must not mistake', () => {
  const owned = (shared = false) => ({ source: 'private', membership: { role: 'owner', shared } }) as const
  const manifestOf = (name: string) => `---\nname: ${name}\ndescription: About ${name}.\n---\n`
  const file = (path: string, body = 'Text.') => ({ path, contentType: 'text/markdown', body })

  it('lists the skills of a collection kept in Git as read only, which no skill is added to or moved into', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const git = backend.seed({ ...owned(), title: 'Mirrored', contentSource: 'git' }, [file('weekly/SKILL.md', manifestOf('weekly'))])
    const web = backend.seed({ ...owned(), title: 'Drafts' }, [file('status/SKILL.md', manifestOf('status'))])
    const store = new SkillStore(backend)
    await store.reload()
    expect(store.collection(git)).toMatchObject({ inGit: true, permissions: { canEdit: true } })
    expect(store.get(`${git}/weekly/SKILL.md`)).toMatchObject({ editable: false })
    expect(store.collection(web)).toMatchObject({ inGit: false })
    expect(store.get(`${web}/status/SKILL.md`)).toMatchObject({ editable: true })
    await expect(store.setTag(`${web}/status/SKILL.md`, 'Mirrored')).rejects.toThrow('“Mirrored” is kept in Git')
    expect(await backend.listContextDocuments(git)).toHaveLength(1)
  })

  it('refuses to move a skill by a name two of the user’s own collections have, before copying anything', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const from = backend.seed({ ...owned(), title: 'Drafts' }, [file('status/SKILL.md', manifestOf('status'))])
    const shared = backend.seed({ ...owned(true), title: 'Team' }, [])
    const mine = backend.seed({ ...owned(), title: 'Team' }, [])
    const store = new SkillStore(backend)
    await store.reload()
    await expect(store.setTag(`${from}/status/SKILL.md`, 'Team')).rejects.toThrow('You have 2 collections called “Team”')
    expect(await backend.listContextDocuments(from)).toHaveLength(1)
    expect([...await backend.listContextDocuments(shared), ...await backend.listContextDocuments(mine)]).toEqual([])
    expect(store.collections).toHaveLength(3)
  })

  it('keeps a skill in one of two collections called the same where it is filed under that name again', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    backend.seed({ ...owned(true), title: 'Team' }, [])
    const mine = backend.seed({ ...owned(), title: 'Team' }, [file('status/SKILL.md', manifestOf('status'))])
    const store = new SkillStore(backend)
    await store.reload()
    expect(await store.setTag(`${mine}/status/SKILL.md`, 'Team')).toBe(`${mine}/status/SKILL.md`)
  })

  it('deletes a skill’s own files, keeping a skill within it, whether its SKILL.md is right or not', async () => {
    const backend = new MemorySkillsBackend(() => NOW)
    const id = backend.seed({ ...owned(), title: 'Drafts' }, [
      file('weekly/SKILL.md', manifestOf('weekly')), file('weekly/notes.md'),
      file('weekly/internal/SKILL.md', manifestOf('internal')), file('weekly/internal/notes.md'),
      file('weekly/draft/SKILL.md', 'No frontmatter.'), file('weekly/draft/notes.md'),
    ])
    const store = new SkillStore(backend)
    await store.reload()
    await store.open(`${id}/weekly/SKILL.md`)
    // What the dialog says is deleted with it.
    expect(store.get(`${id}/weekly/SKILL.md`)!.files!.map(({ path }) => path)).toEqual([MANIFEST, 'notes.md'])
    expect(store.get(`${id}/weekly/draft/SKILL.md`)).toMatchObject({ problem: 'Skill frontmatter is invalid.' })
    await store.remove(`${id}/weekly/SKILL.md`)
    expect((await backend.listContextDocuments(id)).map(({ path }) => path).toSorted()).toEqual([
      'weekly/draft/SKILL.md', 'weekly/draft/notes.md', 'weekly/internal/SKILL.md', 'weekly/internal/notes.md',
    ])
    expect(store.skills.map(({ id: skill }) => skill).toSorted()).toEqual([`${id}/weekly/draft/SKILL.md`, `${id}/weekly/internal/SKILL.md`])
  })
})
