import { describe, expect, it, vi } from 'vitest'
import type { BlueprintUserSummary, OwnBlueprintsSubscriber } from '@gadgets/workshop-shared/api'
import { TemplateStore, type TemplatesApi } from './TemplateStore'

const own = (id: string, title: string, { pinned, version = 1 }: { pinned?: true; version?: number } = {}): BlueprintUserSummary => {
  const metadata = { title, description: '', author: { type: 'user' as const, id: 'ada@example.com', name: 'Ada' }, created: new Date(0), version, lastUpdated: new Date(0), bindings: {} }
  return { id, title, description: '', version, lastUpdated: new Date(0), pinned, metadata, source: { type: 'workspace', workspaceId: 'ws', workspaceTitle: 'Workspace' } }
}

// What a workspace opened for creating one is asked, and a gadget in it, each let go of as it is
// done with; how often the featured were read; and the listener the account was given for the
// user's own, with whether its lease was let go of.
const fakeApi = ({ featuredUnavailable = false } = {}) => {
  const disposed: string[] = []
  const created: [string | undefined, string | undefined][] = []
  const pictures: unknown[] = []
  // What was asked of a gadget's connections and of its templates, in the order it was.
  const calls: string[] = []
  const updated: [string, { updateCode?: boolean; title?: string; description?: string; screenshot?: unknown }][] = []
  const deleted: string[] = []
  const orphansDeleted: string[] = []
  const unsaved: string[] = []
  const retried: string[] = []
  const listeners: OwnBlueprintsSubscriber[] = []
  let reads = 0
  // What the workspace lists as made from its gadgets, one that stopped part-way included once there is one.
  const listed: { id: string; title: string; description: string; version: number; codeVersionDate: Date; gadgetId?: number; dirty?: boolean; unpublishedChanges?: { code: true } }[] =
    [{ id: 'tpl-1', title: 'Counter', description: '', version: 2, codeVersionDate: new Date(0), unpublishedChanges: { code: true as const } }]
  // Set to have a release stop part-way.
  const stops = { releases: false }
  const api = {
    listFeaturedBlueprints: async () => {
      reads++
      if (featuredUnavailable) throw new Error('Unavailable')
      return []
    },
    listLibraryBlueprints: async () => [],
    subscribeToOwnBlueprints: async (listener: OwnBlueprintsSubscriber) => {
      listeners.push(listener)
      return { [Symbol.dispose]: () => disposed.push('own blueprints') }
    },
    listGatekeeperVendors: async () => [],
    setBlueprintPinned: async () => {},
    deleteOrphanedBlueprint: async (id: string) => {
      orphansDeleted.push(id)
    },
    removeBlueprintFromLibrary: async (id: string) => {
      unsaved.push(id)
    },
    importBlueprint: async (file: ReadableStream<Uint8Array>) => {
      const text = await new Response(file).text()
      if (text !== 'a template') throw new Error('Not a template file.')
      return 'tpl-uploaded'
    },
    openWorkspace: (workspaceId: string) => ({
      getGadget: (workpieceId: number) => ({
        createBlueprint: async (title?: string, description?: string, screenshot?: unknown) => {
          // One whose making stops part-way, as one whose picture could not be written does: the
          // workspace has it by then. And one that is refused before anything is made.
          if (title === 'Stops') listed.push({ id: 'tpl-stopped', title, description: '', version: 1, codeVersionDate: new Date(0), gadgetId: workpieceId, dirty: true })
          if (title === 'Stops') throw new Error('Stopped part-way.')
          if (title === 'Refused') throw new Error('Not now.')
          created.push([title, description])
          pictures.push(screenshot)
          calls.push('create')
          return { id: 'tpl-1' }
        },
        listBindings: async () => [
          { name: 'SHEET', target: 1, resourceTitle: 'Q3 budget', vendorId: 'google', kind: 'gatekeeper' as const },
          { name: 'SKILLS', target: 2, resourceTitle: 'Skills', kind: 'ambient' as const },
          { name: 'LLM', target: 3, resourceTitle: 'Claude Sonnet', kind: 'aiModel' as const },
        ],
        getBlueprintAnnotation: async (name: string) => (name === 'SHEET' ? { title: 'Budget sheet', description: 'The sheet it reads', suggestValue: true } : null),
        setBlueprintAnnotation: async (name: string, annotation: { title: string; description: string; suggestValue?: boolean }) => {
          if (annotation.title === 'Refused') throw new Error('That name is taken.')
          calls.push(`note ${name}: ${annotation.title} / ${annotation.description} / ${annotation.suggestValue}`)
        },
        [Symbol.dispose]: () => disposed.push(`gadget ${workpieceId}`),
      }),
      listBlueprints: async () => [...listed],
      updateBlueprint: async (id: string, options: { updateCode?: boolean; updateBindings?: boolean; title?: string; description?: string; screenshot?: unknown }) => {
        // A change that stops part-way, as one whose picture could not be written does.
        if (options.title === 'Stops' || (stops.releases && options.updateCode)) throw new Error('Stopped part-way.')
        updated.push([id, options])
        calls.push('update')
      },
      deleteBlueprint: async (id: string) => {
        deleted.push(id)
      },
      retryBlueprintPublish: async (id: string) => {
        retried.push(id)
      },
      [Symbol.dispose]: () => disposed.push(`workspace ${workspaceId}`),
    }),
  }
  return { api: api as unknown as TemplatesApi, stops, created, pictures, calls, updated, deleted, orphansDeleted, unsaved, retried, disposed, listeners, reads: () => reads }
}

const COUNTER = { workspaceId: 'ws', workpieceId: 7, title: 'Counter' }

const ready = (store: TemplateStore) => {
  const state = store.getSnapshot()
  if (state.status !== 'ready') throw new Error(`not ready: ${state.status}`)
  return state
}

describe('TemplateStore keeping the user’s own', () => {
  it('lists those the user created whole, from their account, and keeps them as it says each changes', async () => {
    const { api, listeners } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await vi.waitFor(() => expect(listeners).toHaveLength(1))
    // Not ready until both the account and the reads have answered.
    expect(store.getSnapshot().status).toBe('loading')
    await listeners[0].snapshot([own('a', 'Counter', { pinned: true })])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))
    expect(ready(store).templates.map(({ id, mine, metadata }) => [id, mine, metadata.title])).toEqual([['a', true, 'Counter']])
    expect(ready(store).stars).toEqual(['a'])

    // Released again, and a new one created, which is the latest.
    await listeners[0].updated('a', own('a', 'Counter', { pinned: true, version: 2 }))
    await listeners[0].updated('b', own('b', 'Tally'))
    expect(ready(store).templates.map(({ id, metadata }) => [id, metadata.version])).toEqual([['b', 1], ['a', 2]])

    await listeners[0].updated('a', null)
    expect(ready(store).templates.map(({ id }) => id)).toEqual(['b'])
  })

  it('keeps the owner’s unpublished changes even if the catalogue cannot be read', async () => {
    const { api, listeners, reads } = fakeApi({ featuredUnavailable: true })
    const store = new TemplateStore()
    const seen: Array<readonly BlueprintUserSummary[] | undefined> = []
    store.subscribe(() => seen.push(store.getOwnSnapshot()))
    store.connect(api, 'ada')
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('failed'))

    const template = own('a', 'Counter')
    await listeners[0].snapshot([template])
    await listeners[0].updated('a', { ...template, unpublishedChanges: { bindings: true } })
    await listeners[0].updated('a', null)

    expect(seen.slice(-3)).toEqual([[template], [{ ...template, unpublishedChanges: { bindings: true } }], []])
    expect(reads()).toBe(1)
  })

  it('keeps the stars as shown while one of the user’s own changes', async () => {
    const { api, listeners } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await vi.waitFor(() => expect(listeners).toHaveLength(1))
    await listeners[0].snapshot([own('a', 'Counter')])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))
    store.setStars(['a'])
    await listeners[0].updated('a', own('a', 'Counter', { version: 2 }))
    expect(ready(store).stars).toEqual(['a'])
  })

  it('reads the saved again once someone else’s is starred, which saves it, and not for one it has', async () => {
    const { api, listeners, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await vi.waitFor(() => expect(listeners).toHaveLength(1))
    await listeners[0].snapshot([own('a', 'Counter')])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))
    const before = reads()
    store.setStars(['a'])
    await Promise.resolve()
    expect(reads()).toBe(before)
    store.setStars(['a', 'theirs'])
    // Taken off again before the read is back: the stars stay as last chosen, not as it read them.
    store.setStars(['a'])
    await vi.waitFor(() => expect(reads()).toBe(before + 1))
    await Promise.resolve()
    expect(ready(store).stars).toEqual(['a'])
  })

  it('subscribes again over a new connection, letting go of the old, and ignores what the old is told', async () => {
    const first = fakeApi()
    const second = fakeApi()
    const store = new TemplateStore()
    store.connect(first.api, 'ada')
    await vi.waitFor(() => expect(first.listeners).toHaveLength(1))
    store.connect(second.api, 'ada')
    await vi.waitFor(() => expect(second.listeners).toHaveLength(1))
    await vi.waitFor(() => expect(first.disposed).toEqual(['own blueprints']))
    await second.listeners[0].snapshot([own('b', 'Tally')])
    await first.listeners[0].snapshot([own('a', 'Counter')])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))
    expect(ready(store).templates.map(({ id }) => id)).toEqual(['b'])
  })

  it('starts over for another account, showing none of the last one’s meanwhile', async () => {
    const first = fakeApi()
    const second = fakeApi()
    const store = new TemplateStore()
    store.connect(first.api, 'ada')
    await vi.waitFor(() => expect(first.listeners).toHaveLength(1))
    await first.listeners[0].snapshot([own('a', 'Counter', { pinned: true })])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))

    store.connect(second.api, 'grace')
    expect(store.getSnapshot().status).toBe('loading')
    expect(store.getOwnSnapshot()).toBeUndefined()
    // The new account's catalogue is read before its own are known: still nothing of the last one's.
    await vi.waitFor(() => expect(second.reads()).toBe(1))
    await vi.waitFor(() => expect(second.listeners).toHaveLength(1))
    expect(store.getSnapshot().status).toBe('loading')
    await second.listeners[0].snapshot([own('b', 'Tally')])
    await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'))
    expect(ready(store)).toMatchObject({ stars: [] })
    expect(ready(store).templates.map(({ id }) => id)).toEqual(['b'])
  })
})

describe('TemplateStore creating', () => {
  it('creates a template from a gadget under the title and what it is for that were given, else its own title', async () => {
    const { api, created, disposed } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    expect(await store.create(COUNTER, { title: '  Tally  ', description: ' Counts things ' })).toBe('tpl-1')
    await store.create(COUNTER, { title: ' ', description: '' })
    expect(created).toEqual([['Tally', 'Counts things'], ['Counter', undefined]])
    expect(disposed).toEqual(['gadget 7', 'workspace ws', 'gadget 7', 'workspace ws'])
  })

  it('lists what a workspace has made, and releases code as a template’s next version and bindings alone otherwise, reading the featured again', async () => {
    const { api, updated, disposed, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    expect((await store.createdFrom('ws')).map(({ id, unpublishedChanges }) => [id, unpublishedChanges])).toEqual([['tpl-1', { code: true }]])
    await store.release('ws', 'tpl-1', { code: true, bindings: true })
    await store.release('ws', 'tpl-1', { bindings: true })
    expect(updated).toEqual([['tpl-1', { updateCode: true }], ['tpl-1', { updateBindings: true }]])
    expect(reads()).toBe(3)
    expect(disposed).toEqual(['workspace ws', 'workspace ws', 'workspace ws'])
  })

  it('changes a template’s title and what it is for without releasing its code', async () => {
    const { api, updated, disposed, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.update('ws', 'tpl-1', { title: 'Tally', description: 'Counts things' })
    expect(updated).toEqual([['tpl-1', { title: 'Tally', description: 'Counts things' }]])
    expect(reads()).toBe(2)
    expect(disposed).toEqual(['workspace ws'])
  })

  it('sends a template’s last change again from its workspace, then reads the featured again', async () => {
    const { api, retried, updated, disposed, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.retry('ws', 'tpl-1')
    expect(retried).toEqual(['tpl-1'])
    // Nothing new is released.
    expect(updated).toEqual([])
    expect(reads()).toBe(2)
    expect(disposed).toEqual(['workspace ws'])
  })

  it('gives a template a picture as it is created, and changes or takes away the one it has', async () => {
    const { api, pictures, updated } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    const screenshot = { mimeType: 'image/jpeg' as const, content: new Uint8Array([1, 2, 3]) }
    await store.create(COUNTER, { screenshot })
    await store.create(COUNTER)
    await store.update('ws', 'tpl-1', { title: 'Tally', description: '', screenshot })
    await store.update('ws', 'tpl-1', { title: 'Tally', description: '', screenshot: null })
    expect(pictures).toEqual([screenshot, undefined])
    expect(updated).toEqual([
      ['tpl-1', { title: 'Tally', description: '', screenshot }],
      ['tpl-1', { title: 'Tally', description: '', screenshot: null }],
    ])
  })

  it('lists the connections a template carries, with what it says of each now', async () => {
    const { api, disposed } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    expect((await store.connections(COUNTER)).map(({ name, kind, note }) => [name, kind, note])).toEqual([
      ['SHEET', 'service', { title: 'Budget sheet', description: 'The sheet it reads', suggest: true }],
      // What every gadget is given by itself is left out; what nothing was said of is named after what it reaches.
      ['LLM', 'model', { title: 'Claude Sonnet', description: '', suggest: false }],
    ])
    expect(disposed).toEqual(['gadget 7', 'workspace ws'])
  })

  it('sends a picture after the change it was on its way with, when that is sent again', async () => {
    const { api, retried, updated } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    const picture = { mimeType: 'image/jpeg' as const, content: new Uint8Array([1, 2, 3]) }
    await expect(store.update('ws', 'tpl-1', { title: 'Stops', description: '', screenshot: picture })).rejects.toThrow('Stopped part-way.')

    // The workspace sends the change again without the picture, which is then sent by itself.
    await store.retry('ws', 'tpl-1')
    expect(retried).toEqual(['tpl-1'])
    expect(updated).toEqual([['tpl-1', { screenshot: picture }]])

    // Once: the next time there is nothing waiting.
    await store.retry('ws', 'tpl-1')
    expect(updated).toHaveLength(1)
  })

  it('sends the picture a template was being made with after its making is sent again, to the one that stopped', async () => {
    const { api, updated } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    const picture = { mimeType: 'image/jpeg' as const, content: new Uint8Array([1, 2, 3]) }
    // Its id is not given when its making stops: the workspace lists it as stopped, of this gadget.
    await expect(store.create(COUNTER, { title: 'Stops', screenshot: picture })).rejects.toThrow('Stopped part-way.')
    // Another template's last change is not what the picture was on its way with.
    await store.retry('ws', 'tpl-1')
    expect(updated).toEqual([])
    await store.retry('ws', 'tpl-stopped')
    expect(updated).toEqual([['tpl-stopped', { screenshot: picture }]])
  })

  it('sends no picture after a change it was no part of', async () => {
    const { api, updated, stops } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    const first = { mimeType: 'image/jpeg' as const, content: new Uint8Array([1]) }
    const second = { mimeType: 'image/jpeg' as const, content: new Uint8Array([2]) }
    // Refused before anything was made: there is no template for its picture to wait for.
    await expect(store.create(COUNTER, { title: 'Refused', screenshot: first })).rejects.toThrow('Not now.')
    // Made with another picture, then a release of its code stops, which is what is sent again.
    const id = await store.create(COUNTER, { screenshot: second })
    stops.releases = true
    await expect(store.release('ws', id, { code: true })).rejects.toThrow('Stopped part-way.')
    await store.retry('ws', id)
    expect(updated).toEqual([])

    // Nor one that waited for an earlier change, once a later one has stopped in its place.
    stops.releases = false
    await expect(store.update('ws', id, { title: 'Stops', description: '', screenshot: first })).rejects.toThrow('Stopped part-way.')
    stops.releases = true
    await expect(store.release('ws', id, { code: true })).rejects.toThrow('Stopped part-way.')
    await store.retry('ws', id)
    expect(updated).toEqual([])
  })

  it('keeps no note of a connection that is bound to something else than its writer saw', async () => {
    const { api, calls } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    // SHEET reaches connection 1 in the workspace; the form was opened when it reached 8.
    await expect(store.create(COUNTER, { notes: [['SHEET', { title: 'Budget sheet', description: '', suggestValue: true }, 8]] }))
      .rejects.toThrow('“SHEET” is connected to something else')
    await expect(store.update('ws', 'tpl-1', { title: 'Tally', description: '', notes: { workpieceId: 7, annotations: [['SHEET', { title: 'Budget sheet', description: '', suggestValue: true }, 8]] } }))
      .rejects.toThrow('“SHEET” is connected to something else')
    // Nothing was kept, made or released.
    expect(calls).toEqual([])
    // As its writer saw it, it is kept.
    await store.create(COUNTER, { notes: [['SHEET', { title: 'Budget sheet', description: '', suggestValue: true }, 1]] })
    expect(calls).toEqual(['note SHEET: Budget sheet /  / true', 'create'])
  })

  it('keeps what a new template is to say of its connections before it is made, and makes none if that is refused', async () => {
    const { api, calls, disposed } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.create(COUNTER, { notes: [['SHEET', { title: 'Budget sheet', description: 'The plan', suggestValue: false }]] })
    expect(calls).toEqual(['note SHEET: Budget sheet / The plan / false', 'create'])
    await expect(store.create(COUNTER, { notes: [['SHEET', { title: 'Refused', description: '', suggestValue: false }]] })).rejects.toThrow('That name is taken.')
    expect(calls).toHaveLength(2)
    expect(disposed).toEqual(['gadget 7', 'workspace ws', 'gadget 7', 'workspace ws'])
  })

  it('keeps what a template is to say of its connections, then takes them with its title in one change', async () => {
    const { api, calls, updated, disposed } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.update('ws', 'tpl-1', { title: 'Tally', description: '', notes: { workpieceId: 7, annotations: [['LLM', { title: 'Writer', description: '', suggestValue: true }]] } })
    // With none changed, its connections are left as the template has them.
    await store.update('ws', 'tpl-1', { title: 'Tally', description: '', notes: { workpieceId: 7, annotations: [] } })
    expect(calls).toEqual(['note LLM: Writer /  / true', 'update', 'update'])
    expect(updated).toEqual([['tpl-1', { title: 'Tally', description: '', updateBindings: true }], ['tpl-1', { title: 'Tally', description: '' }]])
    expect(disposed).toEqual(['gadget 7', 'workspace ws', 'workspace ws'])
  })

  it('deletes a template from its workspace', async () => {
    const { api, deleted, disposed } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.remove('ws', 'tpl-1')
    expect(deleted).toEqual(['tpl-1'])
    expect(disposed).toEqual(['workspace ws'])
  })

  it('deletes one with no workspace from the user’s account, opening none, and reads the saved again', async () => {
    const { api, orphansDeleted, deleted, disposed, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.removeOrphan('tpl-gone')
    expect(orphansDeleted).toEqual(['tpl-gone'])
    expect(deleted).toEqual([])
    expect(disposed).toEqual([])
    expect(reads()).toBe(2)
  })

  it('takes one of someone else’s out of the user’s library, deleting nothing, and reads the saved again', async () => {
    const { api, unsaved, orphansDeleted, deleted, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    await store.unsave('tpl-saved')
    expect(unsaved).toEqual(['tpl-saved'])
    expect([orphansDeleted, deleted]).toEqual([[], []])
    expect(reads()).toBe(2)
  })

  it('takes in a template from a file, gives its new id and reads the saved again; one that is refused reads nothing', async () => {
    const { api, reads } = fakeApi()
    const store = new TemplateStore()
    store.connect(api, 'ada')
    expect(await store.upload(new Blob(['a template']).stream())).toBe('tpl-uploaded')
    expect(reads()).toBe(2)
    await expect(store.upload(new Blob(['a picture']).stream())).rejects.toThrow('Not a template file.')
    expect(reads()).toBe(2)
  })

  it('refuses to create before it is connected', async () => {
    await expect(new TemplateStore().create(COUNTER)).rejects.toThrow('Not connected.')
  })
})
