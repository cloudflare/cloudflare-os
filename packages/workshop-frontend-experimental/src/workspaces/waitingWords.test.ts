import { describe, expect, it } from 'vitest'
import { waitingWords } from './waitingWords'

describe('waitingWords', () => {
  it('names the one kind that waits, and only how many where several do', () => {
    expect(waitingWords({ gadgets: 0, chats: 0 })).toBeUndefined()
    expect(waitingWords({ gadgets: 1, chats: 0 })).toBe('A gadget needs you')
    expect(waitingWords({ gadgets: 2, chats: 0 })).toBe('2 gadgets need you')
    expect(waitingWords({ gadgets: 0, chats: 1 })).toBe('A chat needs you')
    expect(waitingWords({ gadgets: 0, chats: 3 })).toBe('3 chats need you')
    expect(waitingWords({ gadgets: 1, chats: 2 })).toBe('3 things need you')
  })
})
