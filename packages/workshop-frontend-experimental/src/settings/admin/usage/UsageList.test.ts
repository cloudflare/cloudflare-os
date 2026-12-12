import { describe, expect, it } from 'vitest'
import { orderFrom } from './UsageList'

describe('orderFrom', () => {
  it('turns the order round on its own heading, and starts another most first, names A to Z', () => {
    expect(orderFrom({ by: 'spend', direction: 'desc' }, 'spend')).toEqual({ by: 'spend', direction: 'asc' })
    expect(orderFrom({ by: 'spend', direction: 'asc' }, 'spend')).toEqual({ by: 'spend', direction: 'desc' })
    expect(orderFrom({ by: 'spend', direction: 'asc' }, 'turns')).toEqual({ by: 'turns', direction: 'desc' })
    expect(orderFrom({ by: 'spend', direction: 'desc' }, 'name', 'name')).toEqual({ by: 'name', direction: 'asc' })
  })
})
