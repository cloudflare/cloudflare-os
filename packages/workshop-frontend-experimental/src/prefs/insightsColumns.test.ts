import { describe, expect, it } from 'vitest'
import { columnChoices } from './insightsColumns'

describe('columnChoices', () => {
  it('keeps what is on or off and drops the rest', () => {
    expect(columnChoices({ spend: true, turns: false, odd: 'yes' })).toEqual({ spend: true, turns: false })
  })

  it('reads anything else as nothing kept', () => {
    expect(columnChoices(['spend'])).toBeUndefined()
    expect(columnChoices(null)).toBeUndefined()
  })
})
