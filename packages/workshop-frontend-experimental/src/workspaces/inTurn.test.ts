import { describe, expect, it } from 'vitest'
import { inTurn } from './inTurn'

describe('inTurn', () => {
  it('sends the next for a key only once the last has settled, and others meanwhile', async () => {
    const turns = new Map<string, Promise<unknown>>()
    const sent: string[] = []
    let finishFirst = () => {}
    const first = inTurn(turns, 'a', () => new Promise<void>((resolve) => {
      sent.push('first')
      finishFirst = resolve
    }))
    const second = inTurn(turns, 'a', async () => void sent.push('second'))
    await inTurn(turns, 'b', async () => void sent.push('other'))
    expect(sent).toEqual(['first', 'other'])
    finishFirst()
    await Promise.all([first, second])
    expect(sent).toEqual(['first', 'other', 'second'])
  })

  it('sends the next after one that was refused, which only its own asker hears of', async () => {
    const turns = new Map<string, Promise<unknown>>()
    const refused = inTurn(turns, 'a', () => Promise.reject(new Error('no')))
    const next = inTurn(turns, 'a', async () => 'done')
    await expect(refused).rejects.toThrow('no')
    await expect(next).resolves.toBe('done')
  })
})
