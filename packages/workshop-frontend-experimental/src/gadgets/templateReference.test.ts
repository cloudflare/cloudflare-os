import { describe, expect, it, vi } from 'vitest'
import { parseTemplateReference, TemplateReference } from './templateReference'

const ID = '0123456789abcdef0123456789abcdef'

describe('parseTemplateReference', () => {
  it('reads the id out of a link to a template’s page, as this app and the old one have it', () => {
    expect(parseTemplateReference(`https://gadgets.example/library/templates/${ID}`)).toBe(ID)
    expect(parseTemplateReference(`https://gadgets.example/blueprint/${ID}`)).toBe(ID)
  })

  it('tolerates what a pasted link picks up around the id', () => {
    expect(parseTemplateReference(`  https://gadgets.example/library/templates/${ID}/?ref=chat#top \n`)).toBe(ID)
  })

  it('takes a bare id as it is', () => {
    expect(parseTemplateReference(` ${ID}\n`)).toBe(ID)
  })

  // One of the deployment's own is named rather than random hex.
  it('reads an id that is not hex', () => {
    expect(parseTemplateReference('http://localhost:3001/library/templates/format.document')).toBe('format.document')
    expect(parseTemplateReference('format.document')).toBe('format.document')
  })

  it('refuses a link to something other than a template', () => {
    expect(parseTemplateReference(`https://gadgets.example/workspace/${ID}`)).toBeNull()
    expect(parseTemplateReference(`https://gadgets.example/library/templates/${ID}/edit`)).toBeNull()
    expect(parseTemplateReference('https://gadgets.example/library/templates/')).toBeNull()
    expect(parseTemplateReference(`javascript:/blueprint/${ID}`)).toBeNull()
  })

  it('refuses text that is neither an id nor a link', () => {
    expect(parseTemplateReference('')).toBeNull()
    expect(parseTemplateReference('my template')).toBeNull()
    expect(parseTemplateReference(`blueprint/${ID}`)).toBeNull()
  })

  // They name what the templates' store keeps for itself, never a template.
  it('refuses an id with a leading dot, bare or in a link', () => {
    expect(parseTemplateReference('.featured')).toBeNull()
    expect(parseTemplateReference('https://gadgets.example/blueprint/.featured')).toBeNull()
  })

  it('refuses an id that is not validly encoded', () => {
    expect(parseTemplateReference('https://gadgets.example/blueprint/%E0%A4%A')).toBeNull()
  })
})

type Found = { title: string }

// A reader whose answers are given when the test says, by the id asked for.
const answers = () => {
  const pending = new Map<string, PromiseWithResolvers<Found | null>>()
  const read = vi.fn<(id: string) => Promise<Found | null>>((id) => {
    const answer = Promise.withResolvers<Found | null>()
    pending.set(id, answer)
    return answer.promise
  })
  return { read, pending }
}

describe('TemplateReference', () => {
  it('says nothing is typed, or that what is typed names no template, without reading', () => {
    const { read } = answers()
    const reference = new TemplateReference(read)
    expect(reference.getSnapshot()).toEqual({ text: '', lookup: { status: 'empty' } })
    reference.set('  ')
    expect(reference.getSnapshot().lookup).toEqual({ status: 'empty' })
    reference.set('my template')
    expect(reference.getSnapshot()).toEqual({ text: 'my template', lookup: { status: 'invalid' } })
    expect(read).not.toHaveBeenCalled()
  })

  it('looks up what is typed, and finds the template, none, or that it could not be read', async () => {
    const { read, pending } = answers()
    const reference = new TemplateReference(read)
    const heard = vi.fn<() => void>()
    reference.subscribe(heard)

    reference.set(`https://gadgets.example/blueprint/${ID}`)
    expect(reference.getSnapshot().lookup).toEqual({ status: 'loading' })
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(ID))
    pending.get(ID)!.resolve({ title: 'Tip jar' })
    await vi.waitFor(() => expect(reference.getSnapshot().lookup).toEqual({ status: 'found', id: ID, template: { title: 'Tip jar' } }))
    expect(heard).toHaveBeenCalledTimes(2)

    reference.set('gone')
    await vi.waitFor(() => expect(pending.has('gone')).toBe(true))
    pending.get('gone')!.resolve(null)
    await vi.waitFor(() => expect(reference.getSnapshot().lookup).toEqual({ status: 'notFound' }))

    reference.set('unreachable')
    await vi.waitFor(() => expect(pending.has('unreachable')).toBe(true))
    pending.get('unreachable')!.reject(new Error('offline'))
    await vi.waitFor(() => expect(reference.getSnapshot().lookup).toEqual({ status: 'failed' }))
  })

  it('keeps only the answer for what is typed now', async () => {
    const { read, pending } = answers()
    const reference = new TemplateReference(read)
    reference.set('first')
    reference.set('second')
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    pending.get('second')!.resolve({ title: 'Second' })
    await vi.waitFor(() => expect(reference.getSnapshot().lookup.status).toBe('found'))
    // The slow answer for what was typed before changes nothing.
    pending.get('first')!.resolve({ title: 'First' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reference.getSnapshot()).toEqual({ text: 'second', lookup: { status: 'found', id: 'second', template: { title: 'Second' } } })

    // Nor one for what was since cleared.
    reference.set('third')
    reference.set('')
    await vi.waitFor(() => expect(pending.has('third')).toBe(true))
    pending.get('third')!.resolve({ title: 'Third' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reference.getSnapshot().lookup).toEqual({ status: 'empty' })
  })

  it('could not read it where the reader throws, as with no connection', async () => {
    const reference = new TemplateReference<Found>(() => {
      throw new Error('no connection')
    })
    reference.set(ID)
    await vi.waitFor(() => expect(reference.getSnapshot().lookup).toEqual({ status: 'failed' }))
  })
})
