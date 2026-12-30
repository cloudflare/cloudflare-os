import { describe, expect, it } from 'vitest'
import { TemplateFeaturing, type FeaturingAdmin } from './TemplateFeaturing'

// An admin capability over one template: whether it is featured (null for one that cannot be),
// each change asked of it, and a refusal for the next change where there is to be one.
const fakeAdmin = (featured: boolean | null, { refuses }: { refuses?: string } = {}) => {
  const changes: [string, boolean][] = []
  const admin: FeaturingAdmin = {
    isBlueprintFeatured: async () => featured,
    setBlueprintFeatured: async (id, next) => {
      changes.push([id, next])
      if (refuses) throw new Error(refuses)
    },
  }
  return { admin, changes }
}

describe('TemplateFeaturing', () => {
  it('says whether a template is featured once that is read, and nothing of one that cannot be', async () => {
    const featuring = new TemplateFeaturing(fakeAdmin(true).admin, 'tpl')
    expect(featuring.getSnapshot()).toEqual({ busy: false })
    await featuring.read()
    expect(featuring.getSnapshot()).toEqual({ featured: true, busy: false })

    const uploaded = new TemplateFeaturing(fakeAdmin(null).admin, 'tpl')
    await uploaded.read()
    expect(uploaded.getSnapshot().featured).toBeUndefined()
    // Nothing is offered, so nothing is asked.
    await uploaded.set(true)
    expect(uploaded.getSnapshot()).toEqual({ busy: false })
  })

  it('shows a change at once, makes it, and tells of it once made', async () => {
    const { admin, changes } = fakeAdmin(false)
    let told = 0
    const featuring = new TemplateFeaturing(admin, 'tpl', () => told++)
    await featuring.read()
    const seen: unknown[] = []
    featuring.subscribe(() => seen.push(featuring.getSnapshot()))
    await featuring.set(true)
    expect(seen).toEqual([{ featured: true, busy: true }, { featured: true, busy: false }])
    expect(changes).toEqual([['tpl', true]])
    expect(told).toBe(1)
    // As it is already: nothing to ask.
    await featuring.set(true)
    expect(changes).toHaveLength(1)
  })

  it('puts a refused change back, with why, and tells of nothing', async () => {
    const { admin } = fakeAdmin(true, { refuses: 'Blueprint not featureable.' })
    let told = 0
    const featuring = new TemplateFeaturing(admin, 'tpl', () => told++)
    await featuring.read()
    await featuring.set(false)
    expect(featuring.getSnapshot()).toEqual({ featured: true, busy: false, problem: 'Couldn’t stop featuring the blueprint: Blueprint not featureable.' })
    expect(told).toBe(0)
  })

  it('makes one change at a time, and says nothing once stopped', async () => {
    let release: (() => void) | undefined
    const changes: boolean[] = []
    const admin: FeaturingAdmin = {
      isBlueprintFeatured: async () => false,
      setBlueprintFeatured: (_id, next) => new Promise<void>((resolve) => {
        changes.push(next)
        release = resolve
      }),
    }
    const featuring = new TemplateFeaturing(admin, 'tpl')
    await featuring.read()
    const first = featuring.set(true)
    await featuring.set(false)
    expect(changes).toEqual([true])
    featuring.stop()
    release?.()
    await first
    // As it was when it was stopped.
    expect(featuring.getSnapshot()).toEqual({ featured: true, busy: true })
  })
})
